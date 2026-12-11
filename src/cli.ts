import { realpathSync, rmSync } from "node:fs";
import { relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { branchName } from "./branch.js";
import { createCommandPorts, isAlive, processStart } from "./command-ports.js";
import { resumeRun, startRun } from "./driver/driver.js";
import { stepName } from "./driver/machine.js";
import { type Ports, runRefs } from "./driver/ports.js";
import { MAX_GATES } from "./driver/prompt.js";
import { isRunId, newRunId } from "./driver/run-id.js";
import { createStore, type Store } from "./driver/run-store.js";
import type { RunState } from "./driver/state.js";
import { createGit, type Git } from "./git.js";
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
}

/** Exit codes: 0 done (a run ended green), 1 a run stopped otherwise or could not go on, 2 the command line was not understood. */
export const EXIT_OK = 0;
export const EXIT_STOPPED = 1;
export const EXIT_USAGE = 2;

/** The iteration cap: at most this many agent turns per run. PL1.6 makes it configurable. */
export const ITERATION_CAP = 3;

// Lists only what is built. A command appears here in the pull request that adds its code and its test.
export const HELP = `pharn-loop: a task in, a green branch out, checked by a gate the agent cannot game.

Usage:
  pharn-loop run "<task>" --agent "<command>" --gate "<command>" [--gate "<command>" ...] [--setup "<command>"]
      Run the task in a new worktree on a new branch until the gate commands all pass or the run
      stops. Prints the run id, the branch and the worktree first.
  pharn-loop status [<id>]
      Show a run's state, where its branch and worktree are, and how it stopped. Without an id,
      the latest run.
  pharn-loop resume <id>
      Continue a run whose driver was killed.
  pharn-loop clean <id>
      Remove a stopped run's worktree, its refs and its state. Its branch is kept.
  pharn-loop --help       Show this help.
  pharn-loop --version    Print the version.

A run starts from the commit HEAD points to and never touches this checkout: changes that are not
committed are not part of it. It works in its own worktree under $XDG_STATE_HOME/pharn-loop (or
~/.local/state/pharn-loop), on a branch pharn-loop/<slug>. Every agent turn is committed; a green
run is squashed into one commit. Nothing is pushed. Runs in one repository can go on side by side.

--setup runs once in the new worktree before the gate, to install what the gate needs. --agent,
--gate and --setup are interim: each runs with sh -c, and the agent reads the prompt on its
standard input. Agent adapters and a configuration file will replace them.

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
  const { agent, gate, setup } = parsed.values;
  if (command !== "run" && (agent !== undefined || gate !== undefined || setup !== undefined)) {
    return usageError(io, `--agent, --gate and --setup are options of run, not of ${command}`);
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
      gate: { type: "string", multiple: true },
      setup: { type: "string", multiple: true },
    },
    allowPositionals: true,
    strict: true,
  });
}

async function run(
  rest: readonly string[],
  options: { agent?: string | undefined; gate?: string[] | undefined; setup?: string[] | undefined },
  io: Io,
  context: Context,
): Promise<number> {
  const [task, ...extra] = rest;
  if (task === undefined || task.trim() === "") return usageError(io, "run needs a task");
  if (extra.length > 0) return usageError(io, 'run takes one task: put it in quotes, as in run "<task>"');
  if (options.agent === undefined || options.agent.trim() === "") return usageError(io, "run needs --agent");
  const gates = options.gate ?? [];
  if (gates.length === 0 || gates.some((gate) => gate.trim() === "")) {
    return usageError(io, "run needs at least one --gate, and no empty one");
  }
  if (gates.length > MAX_GATES) return usageError(io, `run takes at most ${MAX_GATES} --gate`);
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
  const commonDir = git.commonDir(root);
  const store = createStore(commonDir);
  const id = newRunId();
  const path = worktreePath(context.env, commonDir, id);
  const lock = takeLock(commonDir, id);
  if (lock.kind === "busy") return refuse(io, `run ${id} is taken by process ${lock.holder.pid}`);
  try {
    const base = git.head(root);
    const branch = branchName(task, id);
    try {
      git.addWorktree(root, path, branch, base);
    } catch (error) {
      return refuse(io, `cannot create the run's worktree ${path} on the branch ${branch}: ${messageOf(error)}`);
    }
    io.stdout(`run ${id}\nbranch: ${branch}\nworktree: ${path}\n`);
    if (!git.isClean(root)) {
      io.stderr(
        `pharn-loop: the run starts from HEAD ${base}: the changes not committed in this checkout are not in it\n`,
      );
    }
    const state = await startRun(
      { id, task, base, root: path, branch, setup, agent: options.agent, gates, cap: ITERATION_CAP },
      ports(git, store, io, context),
    );
    return report(io, state);
  } finally {
    lock.release();
  }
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
    const result = await resumeRun(id, ports(git, store, io, context));
    if (result.kind === "refused") {
      return refuse(io, `cannot resume run ${id}: ${escapeControlCharacters(result.reason)}`);
    }
    if (!result.ran) io.stdout(`run ${id} had already stopped\n`);
    return report(io, result.state);
  } finally {
    lock.release();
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
    const unfinished = whyUnfinished(state);
    if (unfinished !== null) return refuse(io, `cannot clean run ${id}: ${unfinished}`);
    if (isInside(context.cwd, state.root)) {
      return refuse(io, `cannot clean run ${id}: this directory is in its worktree; run clean from another checkout`);
    }
    git.removeWorktree(root, state.root);
    const refs = git.deleteRefs(root, runRefs(id));
    store.remove(id);
    cleaned = true;
    io.stdout(`removed the worktree ${state.root}\n`);
    io.stdout(`removed ${refs.length} ${refs.length === 1 ? "ref" : "refs"} under ${runRefs(id)}\n`);
    io.stdout(`removed the state of run ${id}\n`);
    io.stdout(`kept the branch ${state.branch}: git branch -D ${state.branch} removes it\n`);
    return EXIT_OK;
  } finally {
    lock.release();
    if (cleaned) rmSync(lockPath(commonDir, id), { recursive: true, force: true });
  }
}

/** Why `clean` must keep a run, or null when it has stopped and holds nothing left to do. */
function whyUnfinished(state: RunState): string | null {
  if (state.stop === null) {
    if (isAlive(state.driverPid, state.driverStart))
      return `it is still running: its driver is process ${state.driverPid}`;
    const step = state.inFlight;
    if (step !== null && step.pid !== null && isAlive(step.pid, step.pidStart)) {
      return `the process of its step is still running: process ${step.pid}`;
    }
    return `it has not stopped: pharn-loop resume ${state.id} goes on with it`;
  }
  if (state.stop.stop === "green" && state.squash === null) {
    return `it is green and not squashed: pharn-loop resume ${state.id} squashes it`;
  }
  return null;
}

/** True when `path` is `dir` or inside it, symbolic links resolved. */
function isInside(path: string, dir: string): boolean {
  const inside = relative(realPathOf(dir), realPathOf(path));
  return inside === "" || (!inside.startsWith("..") && resolve(realPathOf(dir), inside) === realPathOf(path));
}

function realPathOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function ports(git: Git, store: Store, io: Io, context: Context): Ports {
  const { agent, gate } = createCommandPorts(context.env);
  return {
    agent,
    gate,
    store,
    commit: (root, message) => git.commitAll(root, message),
    squash: (request) => git.squash(request),
    head: (root) => git.head(root),
    tree: (root) => git.tree(root),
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

/** Where the run's work is: its branch and worktree, and for a green run its squashed commit. */
function whereLines(state: RunState): string {
  let lines = `branch: ${state.branch}\nworktree: ${state.root}\n`;
  if (state.stop?.stop === "green") {
    lines += state.squash === null ? `not squashed: pharn-loop resume ${state.id}\n` : `squash: ${state.squash}\n`;
  }
  return lines;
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
