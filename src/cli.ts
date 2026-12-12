import { realpathSync, rmSync } from "node:fs";
import { isAbsolute, normalize, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { COMMAND_ADAPTER, createAgentPort, isAdapterName, NAMED_ADAPTERS } from "./agents/index.js";
import { branchName } from "./branch.js";
import { createCommandPorts, isAlive, processStart } from "./command-ports.js";
import { resumeBlocker, resumeRun, squashGreen, startRun } from "./driver/driver.js";
import { GATE_TIMEOUT_FLOOR_MS } from "./driver/gate-timeout.js";
import { stepName } from "./driver/machine.js";
import { type Ports, runRefs } from "./driver/ports.js";
import { MAX_GATES } from "./driver/prompt.js";
import { isRunId, newRunId } from "./driver/run-id.js";
import { createStore, type Store } from "./driver/run-store.js";
import { MAX_AGENT_TIMEOUT_MS, type RunState } from "./driver/state.js";
import { DISCOVERED_PATH, discoverGates } from "./gate/discover.js";
import {
  checkCommand,
  clearCoverage,
  createCheckPort,
  installedVersion,
  PHARN_CI_PACKAGE,
  PHARN_CI_VERSION,
  pharnCiArgv,
} from "./gate/pharn-ci.js";
import { createGit, type Git, worktreeEnv } from "./git.js";
import { acquireLock, lockPath } from "./lock.js";
import { version } from "./version.js";
import { worktreePath } from "./worktree-path.js";

/** Where the command line writes. The binary passes process.stdout and process.stderr; tests pass collectors. */
export interface Io {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

/** Where the command line runs: its working directory and the environment its child processes get. */
export interface Context {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /**
   * For tests only: the program that stands in for pharn-ci. The binary never sets it, and no environment variable
   * does: a run calls the pharn-ci this package pins.
   */
  pharnCi?: readonly [string, ...string[]];
}

/** Exit codes: 0 done (a run ended green), 1 a run stopped otherwise or could not go on, 2 the command line was not understood. */
export const EXIT_OK = 0;
export const EXIT_STOPPED = 1;
export const EXIT_USAGE = 2;

/** The iteration cap, at most this many agent turns per run, when --max-iter does not set it. */
export const DEFAULT_MAX_ITER = 3;

/** The highest --max-iter: a run that needs more turns than this is not converging. */
export const MAX_MAX_ITER = 100;

/** The time limit of one agent turn when --agent-timeout does not set it, in minutes. */
export const AGENT_TIMEOUT_MINUTES = 60;

/** The longest --agent-timeout, in minutes: a longer delay overflows Node's timer, which then fires at once. */
export const MAX_AGENT_TIMEOUT_MINUTES = Math.floor(MAX_AGENT_TIMEOUT_MS / 60_000);

/**
 * The time limit of each gate command at entry, before its duration is measured, when --gate-timeout does not set it,
 * in minutes: the upper bound of the pharn-oss gate runner (pharn/floor/gate-timeout-core.mjs, over 3 times a measured
 * 9-minute suite).
 */
export const GATE_TIMEOUT_MINUTES = 30;

/** The shortest limit of a gate command after entry when --gate-floor does not set it, in minutes. */
export const GATE_FLOOR_MINUTES = GATE_TIMEOUT_FLOOR_MS / 60_000;

// Lists only what is built. A command appears here in the pull request that adds its code and its test.
export const HELP = `pharn-loop: a task in, a green branch out, checked by a gate the agent cannot game.

Usage:
  pharn-loop run "<task>" (--agent <agent> | --agent-command "<template>") --coverage <report>
                 [--gate "<command>" ...] [--setup "<command>"] [--agent-timeout <minutes>]
                 [--gate-timeout <minutes>] [--gate-floor <minutes>] [--max-iter <n>]
      Run the task in a new worktree on a new branch until the gate passes or the run stops.
      Prints the run id, the branch, the worktree and the gate's pharn-ci version first.
  pharn-loop status [<id>]
      Show a run's state, where its branch and worktree are, and how it stopped. Without an id,
      the latest run.
  pharn-loop resume <id>
      Continue a run whose driver was killed.
  pharn-loop clean <id>
      Remove a stopped run's worktree, its refs and its state, squashing a green run first. Its
      branch is kept.
  pharn-loop --help       Show this help.
  pharn-loop --version    Print the version.

A run starts from the commit HEAD points to and never touches this checkout: changes that are not
committed are not part of it. It works in its own worktree under $XDG_STATE_HOME/pharn-loop (or
~/.local/state/pharn-loop), on a branch pharn-loop/<slug>-<suffix>, the suffix from the run id.
Every agent turn is committed; a green run is squashed into one commit. Nothing is pushed. Runs in
one repository can go on side by side.

--agent starts claude-code (Claude Code) or codex (Codex CLI) headless, in the mode that asks no
question and limits the agent to the run's worktree as far as that agent can. --agent-command runs
any other headless agent with sh -c: {prompt_file} in it stands for the file that holds the prompt
and {cwd} for the worktree, each as one word, quoted or not, and the prompt is also its standard
input. Nothing limits what such a command reaches. An agent turn past --agent-timeout (default
${AGENT_TIMEOUT_MINUTES}, at most ${MAX_AGENT_TIMEOUT_MINUTES} minutes) is killed with every process it started; the
gate judges what the first such turn left, and the second ends the run terminal. Run a real agent
only in a container or a CI job.

The gate is the --gate commands, each run with sh -c, then pharn-ci check (pharn-ci ${PHARN_CI_VERSION},
pinned) on the run's commits against the commit it started from, once every command passed.
--coverage names the lcov or Cobertura report the commands write, a file relative to the
repository root; pharn-ci reads it, and a round that leaves it missing or empty is not green.
Without --gate, a Node project's commands are taken from package.json at that commit: the first
of test:coverage and test, then lint, typecheck and format:check, each run as that commit's
script text, with its pre and post scripts, and node_modules/.bin on the PATH. The gate runs once
on the starting commit before any agent turn, pharn-ci included: a command that fails there, or
does not finish within --gate-timeout (default ${GATE_TIMEOUT_MINUTES} minutes), or no coverage report, stops the run.
Each command's limit after that is 4 times the time it took there, and at least --gate-floor
(default ${GATE_FLOOR_MINUTES} minutes), which only lengthens it. A command killed at its limit is unmeasured, never
passed. pharn-ci exit 2 ends the run terminal.

Each agent turn's prompt holds the task, the gate commands, the iteration and the time limit. After a
red gate it also holds what was red: the commands that failed with the end of their output, or
pharn-ci's fix objects. A run makes at most --max-iter agent turns
(default ${DEFAULT_MAX_ITER}, at most ${MAX_MAX_ITER}), then stops cap with its branch as the last turn left it. A fix that only
a person can make, a review or a split of the change, stops the run needs-person.

--setup runs once in the new worktree before the gate, to install what the gate needs.

The run's state is kept under the git directory, never in the work tree.
Exit codes: 0 green, 1 any other stop or a run that could not start, 2 a usage error.

https://github.com/pharn-dev/pharn-loop
`;

const COMMANDS: ReadonlySet<string> = new Set(["run", "status", "resume", "clean"]);

/** Runs the command line and returns the exit code. Writes only through io. */
export async function main(
  argv: readonly string[],
  io: Io,
  context: Context = { cwd: process.cwd(), env: process.env },
): Promise<number> {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv);
  } catch (error) {
    // The parser's message quotes the argument as typed, so its control characters are escaped first.
    const message = error instanceof Error ? error.message : String(error);
    return usageError(io, escapeControlCharacters(message));
  }
  const [command, ...rest] = parsed.positionals;
  if (command !== undefined && !COMMANDS.has(command)) {
    // An unknown command is an error even next to --help or --version.
    // Shown as a JSON string. JSON.stringify escapes only C0 controls, so DEL and C1 controls are escaped after it.
    return usageError(io, `unknown command ${escapeControlCharacters(JSON.stringify(command))}`);
  }
  if (parsed.values.version) {
    io.stdout(`${version}\n`);
    return EXIT_OK;
  }
  if (parsed.values.help) {
    io.stdout(HELP);
    return EXIT_OK;
  }
  if (command === undefined) return usageError(io, "no command given");
  const values = parsed.values;
  const runOptions = [
    values.agent,
    values["agent-command"],
    values["agent-timeout"],
    values.coverage,
    values.gate,
    values["gate-timeout"],
    values["gate-floor"],
    values["max-iter"],
    values.setup,
  ];
  if (command !== "run" && runOptions.some((value) => value !== undefined)) {
    return usageError(
      io,
      `--agent, --agent-command, --agent-timeout, --coverage, --gate, --gate-timeout, --gate-floor, --max-iter ` +
        `and --setup are options of run, not of ${command}`,
    );
  }
  try {
    if (command === "run") return await run(rest, parsed.values, io, context);
    if (command === "status") return status(rest, io, context);
    if (command === "clean") return clean(rest, io, context);
    return await resume(rest, io, context);
  } catch (error) {
    io.stderr(`pharn-loop: ${escapeControlCharacters(error instanceof Error ? error.message : String(error))}\n`);
    return EXIT_STOPPED;
  }
}

/** Replaces each C0 and C1 control character and DEL with its `\uXXXX` escape, so text from outside is shown as text. */
export function escapeControlCharacters(text: string): string {
  let escaped = "";
  for (const char of text) {
    const code = char.charCodeAt(0);
    const isControl = code <= 0x1f || (code >= 0x7f && code <= 0x9f);
    escaped += isControl ? `\\u${code.toString(16).padStart(4, "0")}` : char;
  }
  return escaped;
}

function parse(argv: readonly string[]) {
  return parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      agent: { type: "string" },
      "agent-command": { type: "string" },
      "agent-timeout": { type: "string" },
      coverage: { type: "string", multiple: true },
      gate: { type: "string", multiple: true },
      "gate-timeout": { type: "string" },
      "gate-floor": { type: "string" },
      "max-iter": { type: "string" },
      setup: { type: "string", multiple: true },
    },
    allowPositionals: true,
    strict: true,
  });
}

async function run(
  rest: readonly string[],
  options: {
    agent?: string | undefined;
    "agent-command"?: string | undefined;
    "agent-timeout"?: string | undefined;
    coverage?: string[] | undefined;
    gate?: string[] | undefined;
    "gate-timeout"?: string | undefined;
    "gate-floor"?: string | undefined;
    "max-iter"?: string | undefined;
    setup?: string[] | undefined;
  },
  io: Io,
  context: Context,
): Promise<number> {
  const [task, ...extra] = rest;
  if (task === undefined || task.trim() === "") return usageError(io, "run needs a task");
  if (extra.length > 0) return usageError(io, 'run takes one task: put it in quotes, as in run "<task>"');
  const agent = agentOf(options);
  if (typeof agent === "string") return usageError(io, agent);
  const minutes = options["agent-timeout"] ?? String(AGENT_TIMEOUT_MINUTES);
  if (!isMinutes(minutes)) {
    return usageError(
      io,
      `--agent-timeout takes a whole number of minutes, 1 to ${MAX_AGENT_TIMEOUT_MINUTES}: ${shown(minutes)}`,
    );
  }
  const gateMinutes = options["gate-timeout"] ?? String(GATE_TIMEOUT_MINUTES);
  if (!isMinutes(gateMinutes)) {
    return usageError(
      io,
      `--gate-timeout takes a whole number of minutes, 1 to ${MAX_AGENT_TIMEOUT_MINUTES}: ${shown(gateMinutes)}`,
    );
  }
  const floorMinutes = options["gate-floor"] ?? String(GATE_FLOOR_MINUTES);
  // Below the built-in floor the value would be stored and then ignored: the limit is at least that floor.
  if (!isMinutes(floorMinutes) || Number(floorMinutes) < GATE_FLOOR_MINUTES) {
    return usageError(
      io,
      `--gate-floor takes a whole number of minutes, ${GATE_FLOOR_MINUTES} to ${MAX_AGENT_TIMEOUT_MINUTES}: ${shown(floorMinutes)}`,
    );
  }
  const maxIter = options["max-iter"] ?? String(DEFAULT_MAX_ITER);
  if (!/^[1-9][0-9]{0,2}$/.test(maxIter) || Number(maxIter) > MAX_MAX_ITER) {
    return usageError(io, `--max-iter takes a whole number of agent turns, 1 to ${MAX_MAX_ITER}: ${shown(maxIter)}`);
  }
  const coverages = options.coverage ?? [];
  if (coverages.length > 1) return usageError(io, "run takes one --coverage");
  const [coverage] = coverages;
  if (coverage === undefined || coverage.trim() === "") {
    return usageError(io, "run needs --coverage <report>: the coverage report the gate commands write");
  }
  const coverageError = coverageProblem(coverage);
  if (coverageError !== null) return usageError(io, `--coverage ${shown(coverage)}: ${coverageError}`);
  const given = options.gate ?? [];
  if (given.some((gate) => gate.trim() === "")) return usageError(io, "--gate takes a command, not an empty one");
  if (given.length > MAX_GATES) return usageError(io, `run takes at most ${MAX_GATES} --gate`);
  const setups = options.setup ?? [];
  if (setups.length > 1) return usageError(io, "run takes at most one --setup");
  const [setup = null] = setups;
  if (setup !== null && setup.trim() === "") return usageError(io, "--setup takes a command, not an empty one");

  const git = createGit(context.env);
  let root: string;
  try {
    root = git.toplevel(context.cwd);
  } catch {
    return refuse(io, "not inside a git work tree");
  }
  if (!git.hasCommit(root)) return refuse(io, "the repository has no commit to start from");
  if (!git.canCommit(root)) {
    return refuse(io, "git has no name and email to commit the run's work with: set user.name and user.email");
  }
  // The base and the gate commands are settled before anything is made for the run: a run that cannot start leaves
  // nothing behind.
  const base = git.head(root);
  let gates = given;
  let discovered: string[] = [];
  if (gates.length === 0) {
    const manifest = git.showFile(root, base, "package.json");
    const found = manifest === null ? { error: "there is none" } : discoverGates(manifest);
    if ("error" in found) {
      return usageError(io, `run needs --gate: no gate command found in package.json at ${base}: ${found.error}`);
    }
    gates = found.gates.map((gate) => gate.command);
    discovered = found.gates.map((gate) => gate.script);
  }
  const mismatch = pharnCiMismatch(context);
  if (mismatch !== null) return refuse(io, mismatch);
  const commonDir = git.commonDir(root);
  const store = createStore(commonDir);
  const id = newRunId();
  const path = worktreePath(context.env, commonDir, id);
  const lock = takeLock(commonDir, id);
  if (lock.kind === "busy") return refuse(io, `run ${id} is taken by process ${lock.holder.pid}`);
  try {
    const branch = branchName(task, id);
    try {
      git.addWorktree(root, path, branch, base);
    } catch (error) {
      return refuse(io, `cannot create the run's worktree ${path} on the branch ${branch}: ${messageOf(error)}`);
    }
    io.stdout(`run ${id}\nbranch: ${branch}\nworktree: ${path}\ngate: ${PHARN_CI_PACKAGE} ${PHARN_CI_VERSION}\n`);
    if (discovered.length > 0) {
      io.stdout(`gate commands from package.json at ${base}: the scripts ${discovered.join(", ")}\n`);
    }
    if (!git.isClean(root)) {
      io.stderr(
        `pharn-loop: the run starts from HEAD ${base}: the changes not committed in this checkout are not in it\n`,
      );
    }
    let state: RunState;
    try {
      state = await startRun(
        {
          id,
          task,
          base,
          root: path,
          branch,
          setup,
          ...agent,
          agentTimeoutMs: Number(minutes) * 60_000,
          gates,
          gatePath: discovered.length > 0 ? [...DISCOVERED_PATH] : [],
          coverage,
          checker: { version: PHARN_CI_VERSION, command: checkCommand(base, coverage) },
          entryTimeoutMs: Number(gateMinutes) * 60_000,
          gateFloorMs: Number(floorMinutes) * 60_000,
          cap: Number(maxIter),
        },
        ports(store, io, context, commonDir),
      );
    } catch (error) {
      undoStart(git, store, io, { root, path, branch, base, id });
      throw error;
    }
    return report(io, state);
  } finally {
    lock.release();
  }
}

/**
 * Why `coverage` cannot name the coverage report, or null when it can: a file inside the repository, given relative to
 * its root, that pharn-ci cannot read as an option.
 */
function coverageProblem(coverage: string): string | null {
  if (isAbsolute(coverage)) return "takes a path relative to the repository root, not an absolute one";
  const path = normalize(coverage);
  if (path === ".." || path.startsWith(`..${sep}`)) return "takes a path inside the repository";
  if (path === "." || coverage.endsWith("/")) return "takes a file, not a directory";
  if (coverage.startsWith("-")) return "takes a path that does not start with -";
  if (/[*?[\]{}]/.test(coverage)) return "takes one file, not a glob";
  return null;
}

/**
 * Why the pharn-ci this run would call is not the pinned one, or null when it is: the program is asked its version.
 */
function pharnCiMismatch(context: Context): string | null {
  const installed = installedVersion(context.pharnCi ?? pharnCiArgv(), worktreeEnv(context.env));
  if (installed === PHARN_CI_VERSION) return null;
  const answer = installed === null ? "does not answer --version" : `is version ${shown(installed)}`;
  return `the gate's ${PHARN_CI_PACKAGE} ${answer}: this pharn-loop pins ${PHARN_CI_VERSION}`;
}

/** True for a whole number of minutes from 1 to the longest a timer waits. */
function isMinutes(text: string): boolean {
  return /^[1-9][0-9]{0,5}$/.test(text) && Number(text) <= MAX_AGENT_TIMEOUT_MINUTES;
}

/** The run's adapter and agent from --agent or --agent-command, or the usage error when they are wrong. */
function agentOf(options: {
  agent?: string | undefined;
  "agent-command"?: string | undefined;
}): { adapter: string; agent: string } | string {
  const { agent, "agent-command": command } = options;
  if (agent !== undefined && command !== undefined) return "run takes --agent or --agent-command, not both";
  if (command !== undefined) {
    if (command.trim() === "") return "--agent-command takes a command, not an empty one";
    return { adapter: COMMAND_ADAPTER, agent: command };
  }
  if (agent === undefined) return "run needs --agent or --agent-command";
  const names = Object.keys(NAMED_ADAPTERS).join(", ");
  if (!isAdapterName(agent))
    return `--agent takes one of ${names}, not ${shown(agent)}: for another agent, use --agent-command`;
  return { adapter: agent, agent };
}

function status(rest: readonly string[], io: Io, context: Context): number {
  if (rest.length > 1) return usageError(io, "status takes at most one run id");
  const [given] = rest;
  if (given !== undefined && !isRunId(given)) return usageError(io, `not a run id: ${shown(given)}`);
  const store = repositoryStore(context);
  const ids = store.list();
  const id = given ?? ids.at(-1);
  if (id === undefined) return refuse(io, "no run in this repository");
  if (!ids.includes(id)) return refuse(io, `no run ${id} in this repository`);
  let state: RunState;
  try {
    state = store.read(id);
  } catch (error) {
    const reason = escapeControlCharacters(error instanceof Error ? error.message : String(error));
    return refuse(io, `run ${id}: cannot read its state: ${reason}`);
  }
  io.stdout(`run ${state.id}\nphase: ${state.phase}\niteration: ${state.iteration} of ${state.cap}\n`);
  io.stdout(`gate: ${PHARN_CI_PACKAGE} ${escapeControlCharacters(state.checker.version)}\n`);
  io.stdout(whereLines(state));
  io.stdout(runningLine(state));
  return EXIT_OK;
}

/**
 * The last line of `status`: how the run stopped, or what still runs. A step's process can outlive its driver, and a
 * resume waits for it to end, so it is named instead of the resume command.
 */
function runningLine(state: RunState): string {
  if (state.stop !== null) return stopLine(state);
  if (isAlive(state.driverPid, state.driverStart)) return `running (driver ${state.driverPid})\n`;
  const step = state.inFlight;
  if (step !== null && step.pid !== null && isAlive(step.pid, step.pidStart)) {
    const name = escapeControlCharacters(stepName(step));
    return `driver not running; the process of its step ${name} is still running: process ${step.pid}\n`;
  }
  return `driver not running: pharn-loop resume ${state.id}\n`;
}

async function resume(rest: readonly string[], io: Io, context: Context): Promise<number> {
  const [id, ...extra] = rest;
  if (id === undefined || extra.length > 0) return usageError(io, "resume takes one run id");
  if (!isRunId(id)) return usageError(io, `not a run id: ${shown(id)}`);
  const git = createGit(context.env);
  const root = git.toplevel(context.cwd);
  const commonDir = git.commonDir(root);
  const store = createStore(commonDir);
  if (!store.list().includes(id)) return refuse(io, `no run ${id} in this repository`);
  const lock = takeLock(commonDir, id);
  if (lock.kind === "busy") {
    return refuse(io, `cannot resume run ${id}: it is still running: its driver is process ${lock.holder.pid}`);
  }
  try {
    const pinned = checkerVersion(store, id);
    if (pinned !== null && pinned !== PHARN_CI_VERSION) {
      return refuse(
        io,
        `cannot resume run ${id}: it started with ${PHARN_CI_PACKAGE} ${escapeControlCharacters(pinned)}, and this ` +
          `pharn-loop calls ${PHARN_CI_VERSION}: a run is judged by one version; pharn-loop clean ${id} removes it`,
      );
    }
    // A run that goes on may run the check: the program it would call must answer the pinned version, as at `run`.
    if (pinned !== null) {
      const mismatch = pharnCiMismatch(context);
      if (mismatch !== null) return refuse(io, `cannot resume run ${id}: ${mismatch}`);
    }
    const result = await resumeRun(id, ports(store, io, context, commonDir));
    if (result.kind === "refused") {
      return refuse(io, `cannot resume run ${id}: ${escapeControlCharacters(result.reason)}`);
    }
    if (!result.ran) io.stdout(`run ${id} had already stopped\n`);
    return report(io, result.state);
  } finally {
    lock.release();
  }
}

/**
 * The pharn-ci version run `id` started with, when the run has not stopped and so may still run a check. Null for a
 * stopped run, which runs no check on resume, and when its state cannot be read: the resume says why.
 */
function checkerVersion(store: Store, id: string): string | null {
  try {
    const state = store.read(id);
    return state.stop === null ? state.checker.version : null;
  } catch {
    return null;
  }
}

function clean(rest: readonly string[], io: Io, context: Context): number {
  const [id, ...extra] = rest;
  if (id === undefined || extra.length > 0) return usageError(io, "clean takes one run id");
  if (!isRunId(id)) return usageError(io, `not a run id: ${shown(id)}`);
  const git = createGit(context.env);
  const root = git.toplevel(context.cwd);
  const commonDir = git.commonDir(root);
  const store = createStore(commonDir);
  if (!store.list().includes(id)) return refuse(io, `no run ${id} in this repository`);
  const lock = takeLock(commonDir, id);
  if (lock.kind === "busy") {
    return refuse(io, `cannot clean run ${id}: process ${lock.holder.pid} is working on it`);
  }
  let cleaned = false;
  try {
    let state: RunState;
    try {
      state = store.read(id);
    } catch (error) {
      return refuse(io, `cannot clean run ${id}: cannot read its state: ${escapeControlCharacters(messageOf(error))}`);
    }
    const unfinished = whyUnfinished(state, createGit(worktreeEnv(context.env)));
    if (unfinished.keep !== null) return refuse(io, `cannot clean run ${id}: ${unfinished.keep}`);
    if (isInside(context.cwd, state.root)) {
      return refuse(io, `cannot clean run ${id}: this directory is in its worktree; run clean from another checkout`);
    }
    if (unfinished.note !== null) io.stdout(`run ${id} ${unfinished.note}\n`);
    // A green run is squashed first, as a resume would. One whose squash cannot be done keeps its iterations under its
    // ref, so its last commit stays reachable once its worktree is gone.
    state = squashGreen(state, ports(store, io, context, commonDir));
    const unsquashed = state.stop?.stop === "green" && state.squash === null;
    if (state.squash !== null && unfinished.squashed !== state.squash) {
      io.stdout(`squashed the iterations of run ${id}: ${state.squash}\n`);
    }
    git.removeWorktree(root, state.root);
    io.stdout(`removed the worktree ${state.root}\n`);
    if (unsquashed) {
      const tip = state.steps.at(-1)?.commit ?? "none";
      io.stdout(`kept the refs under ${runRefs(id)}: the run is green and not squashed; its last commit is ${tip}\n`);
    } else {
      const refs = git.deleteRefs(root, runRefs(id));
      io.stdout(`removed ${refs.length} ${refs.length === 1 ? "ref" : "refs"} under ${runRefs(id)}\n`);
    }
    store.remove(id);
    cleaned = true;
    io.stdout(`removed the state of run ${id}\n`);
    io.stdout(`kept the branch ${state.branch}: git branch -D ${state.branch} removes it\n`);
    return EXIT_OK;
  } finally {
    lock.release();
    if (cleaned) rmSync(lockPath(commonDir, id), { recursive: true, force: true });
  }
}

/**
 * Whether `clean` may remove a run. `keep` says why it must keep it: a process of the run still runs, or a resume can go
 * on with it. A run that has not stopped and that no resume can ever go on with, because its worktree is not the one
 * its last step left or it started with another pharn-ci, is removed, and `note` says why. `squashed` is the squash the state recorded before `clean`.
 */
function whyUnfinished(
  state: RunState,
  /** Git for the run's worktree. */
  git: Git,
): { keep: string | null; note: string | null; squashed: string | null } {
  const result = { keep: null, note: null, squashed: state.squash };
  if (state.stop !== null) return result;
  if (isAlive(state.driverPid, state.driverStart)) {
    return { ...result, keep: `it is still running: its driver is process ${state.driverPid}` };
  }
  const step = state.inFlight;
  if (step !== null && step.pid !== null && isAlive(step.pid, step.pidStart)) {
    return { ...result, keep: `the process of its step is still running: process ${step.pid}` };
  }
  // A run that started with another pharn-ci is one this pharn-loop never resumes.
  if (state.checker.version !== PHARN_CI_VERSION) {
    const started = escapeControlCharacters(state.checker.version);
    return {
      ...result,
      note:
        `had not stopped and cannot be resumed by this pharn-loop: it started with ${PHARN_CI_PACKAGE} ${started}, ` +
        `and this pharn-loop calls ${PHARN_CI_VERSION}`,
    };
  }
  const blocked = resumeBlocker(state, { isAlive, head: git.head, tree: git.tree });
  if (blocked === null) {
    return { ...result, keep: `it has not stopped: pharn-loop resume ${state.id} goes on with it` };
  }
  return { ...result, note: `had not stopped and cannot be resumed: ${escapeControlCharacters(blocked.reason)}` };
}

/** True when `path` is `dir` or inside it, symbolic links resolved. */
function isInside(path: string, dir: string): boolean {
  const inside = relative(realPathOf(dir), realPathOf(path));
  // Outside only when the first component is `..`: a child named `..cache` is inside.
  return !(inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside));
}

function realPathOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * The driver's ports. `commonDir` is the repository's git common directory, where the squash runs. Everything they run
 * runs in the run's worktree, with no variable that points git elsewhere.
 */
function ports(store: Store, io: Io, context: Context, commonDir: string): Ports {
  const env = worktreeEnv(context.env);
  const git = createGit(env);
  return {
    agent: createAgentPort(env),
    gate: createCommandPorts(env).gate,
    // The pinned pharn-ci is looked up when the check runs, so `clean` works without it.
    check: {
      run: (request) => createCheckPort(env, context.pharnCi ?? pharnCiArgv()).run(request),
      clear: clearCoverage,
    },
    store,
    commit: (root, message) => git.commitAll(root, message),
    squash: (request) => git.squash(commonDir, request),
    head: (root) => git.head(root),
    tree: (root) => git.tree(root),
    treeWithout: (root, path) => git.treeWithout(root, path),
    now: () => new Date().toISOString(),
    monotonicMs: () => performance.now(),
    isAlive,
    processStart,
    selfPid: process.pid,
    output: io.stderr,
  };
}

function repositoryStore(context: Context): Store {
  const git = createGit(context.env);
  return createStore(git.commonDir(git.toplevel(context.cwd)));
}

/** Takes run `id`'s lock for this process. */
function takeLock(commonDir: string, id: string) {
  return acquireLock(lockPath(commonDir, id), { pid: process.pid, start: processStart(process.pid), run: id }, isAlive);
}

function report(io: Io, state: RunState): number {
  io.stdout(stopLine(state));
  io.stdout(whereLines(state));
  // A green run whose iterations are not squashed is not done: its branch is not the one change yet.
  return state.stop?.stop === "green" && state.squash !== null ? EXIT_OK : EXIT_STOPPED;
}

/**
 * Where the run's work is: its branch and worktree, for a green run its squashed commit, and for a run stopped on the
 * check the report that says why.
 */
function whereLines(state: RunState): string {
  let lines = `branch: ${state.branch}\nworktree: ${state.root}\n`;
  if (state.stop?.stop === "green") {
    lines += state.squash === null ? `not squashed: pharn-loop resume ${state.id}\n` : `squash: ${state.squash}\n`;
  } else if (state.stop !== null) {
    const last = state.steps.at(-1);
    if (last?.kind === "check" && last.report !== null) lines += `check report: ${last.report}\n`;
  }
  return lines;
}

/**
 * Removes what `run` made before the driver failed, when it failed before the run's state was written: the worktree,
 * the branch and the run's directory. With no state, no `clean` could find them. A run whose state was written keeps
 * everything, for `resume` and `clean`.
 */
function undoStart(
  git: Git,
  store: Store,
  io: Io,
  made: { root: string; path: string; branch: string; base: string; id: string },
): void {
  try {
    store.read(made.id);
    return;
  } catch {
    // No state to resume or clean the run from: what it made is removed below.
  }
  try {
    git.removeWorktree(made.root, made.path);
    git.deleteBranch(made.root, made.branch, made.base);
    store.remove(made.id);
  } catch (error) {
    io.stderr(
      `pharn-loop: cannot remove the worktree ${made.path} and the branch ${made.branch} of run ${made.id}, which did ` +
        `not start: ${escapeControlCharacters(messageOf(error))}\n`,
    );
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stopLine(state: RunState): string {
  const stop = state.stop;
  if (stop === null) return "stop: none\n";
  return `stop: ${stop.stop} (${stop.cause}): ${escapeControlCharacters(stop.step)}\n`;
}

function shown(text: string): string {
  return escapeControlCharacters(JSON.stringify(text));
}

function refuse(io: Io, message: string): number {
  io.stderr(`pharn-loop: ${message}\n`);
  return EXIT_STOPPED;
}

function usageError(io: Io, message: string): number {
  io.stderr(`pharn-loop: ${message}\n\n${HELP}`);
  return EXIT_USAGE;
}
