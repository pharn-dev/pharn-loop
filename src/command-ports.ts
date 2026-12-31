import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { GatePort } from "./driver/ports.js";
import { createTail } from "./driver/tail.js";
import { withoutCommandUrls } from "./gate/git-settings.js";
import { sandboxed, sandboxName } from "./gate/sandbox.js";
import { setupCommandEnv, stepEnv, withoutCommitGraph } from "./git.js";
import { runStep } from "./process.js";
import { hasEnded, PS, processTable } from "./process-table.js";

// The gate commands and the setup command: each a command line from `--gate`, discovered from package.json, or from
// `--setup`, run with `sh -c` and no standard input, and reported by its exit code and, for a gate command, the end of
// what it printed on standard output and standard error, in the order it arrived. Each runs in a process group of its
// own, under its time limit when it has one: past the limit the whole group is killed, and once the command exits
// whatever it left running in the group is killed too. The setup command is no exception: it runs again before each
// round, on the turn's commit, and a process it left in the background could write after the driver's checks. A
// service the gate needs is started before the run. A request's `path` directories, inside the worktree, go first on
// the command's PATH: a Node project's `node_modules/.bin` for the commands taken from its package.json. The
// repository's own `node_modules/.bin`, which npx puts first, goes last (stepEnv).
// The git that a command starts runs no command an `ext::` URL names (src/gate/git-settings.ts), and reads no commit-graph
// file, which a turn or a test can forge (withoutCommitGraph).
// The agent is started by the adapters in `src/agents/`, and the check by `src/gate/pharn-guard.ts`.

export function createCommandPorts(env: NodeJS.ProcessEnv): { gate: GatePort } {
  return {
    gate: {
      run: async (request) => {
        const tail = createTail(request.tailBytes);
        // A gate command of a run whose sandbox is on runs in it (src/gate/sandbox.ts): one that cannot be set up does
        // not start.
        const shell: [string, ...string[]] = ["sh", "-c", request.command];
        let own = env;
        try {
          if (request.setup === true) own = setupCommandEnv(request.cwd, env);
        } catch (error) {
          const why = `git's configuration cannot be read for the setup command: ${(error as Error).message}`;
          return { spawnError: why, timedOut: false, tail: "" };
        }
        const sandbox = request.sandbox ?? null;
        const wrapped =
          sandbox === null
            ? { argv: shell, started: () => true, remove: () => {} }
            : sandboxed(sandbox.sandbox, { cwd: request.cwd, pinned: sandbox.pinned, argv: shell });
        if ("spawnError" in wrapped) return { spawnError: wrapped.spawnError, timedOut: false, tail: "" };
        let outcome: Awaited<ReturnType<typeof runStep>>;
        let started = true;
        try {
          outcome = await runStep({
            who: request.setup === true ? "the setup command" : "the gate command",
            // Not in the tail, which a fix turn's prompt holds: it is not what the command printed.
            say: request.output,
            argv: wrapped.argv,
            cwd: request.cwd,
            env: gateCommandEnv(own, request.cwd, request.path),
            stdin: "ignore",
            output: (chunk) => {
              tail.push(chunk);
              request.output(chunk);
            },
            onStart: request.onStart,
            timeoutMs: request.timeoutMs,
          });
          started = wrapped.started();
        } finally {
          wrapped.remove();
        }
        // The next command would run beside it, so this one's result does not count.
        const { left } = outcome;
        if (left !== undefined) return { spawnError: left.why, timedOut: outcome.timedOut, tail: "", left };
        // A sandbox that never started the command, such as a profile sandbox-exec cannot compile or a bind bubblewrap
        // cannot make, exits with a code of its own, never 0: the command did not run, so the run stops on a command that
        // could not start, not on a red one. What the sandbox said is in the output already. One past its time limit is
        // reported as such.
        if (sandbox !== null && "exitCode" in outcome && outcome.exitCode !== 0 && !outcome.timedOut && !started) {
          return {
            spawnError:
              `the gate's sandbox did not start the command: ${sandboxName(sandbox.sandbox.kind)} exited ` +
              `${outcome.exitCode}, and its output says why`,
            timedOut: false,
            tail: "",
          };
        }
        return "exitCode" in outcome
          ? { exitCode: outcome.exitCode, timedOut: outcome.timedOut, tail: tail.text() }
          : { spawnError: outcome.spawnError, timedOut: false, tail: "" };
      },
    },
  };
}

/**
 * Kills what is left in the process group that process `pid`, started at `start`, led, once that process has ended: a
 * step a killed driver left in flight. It kills nothing while a process runs with the id `pid`, the leader still or a
 * later process given its id, nor when the process list cannot be read, nor when no process is left in the group. A
 * leader that has ended and waits to be reaped (a zombie), as under an init that reaps no child, still has the id, and
 * so does its group: it is taken for the leader when its start is `start`.
 */
export function endGroup(pid: number, start: string | null = null): void {
  const table = processTable();
  if (table.length === 0) return;
  if (table.some((entry) => entry.pid === pid)) {
    const leader = processInfo(pid);
    if (leader === null || !leader.ended || start === null || leader.start !== start) return;
  }
  if (!table.some((entry) => entry.group === pid && entry.pid !== pid)) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The group ended meanwhile.
  }
}

/**
 * The environment of a gate command in the worktree `cwd`, from the run's own, `env`, with the directories `path` first on
 * its PATH, in which git reads no commit-graph file. The swap check gives the test command the same on the base code
 * (src/gate/swap.ts).
 */
export function gateCommandEnv(env: NodeJS.ProcessEnv, cwd: string, path: readonly string[]): NodeJS.ProcessEnv {
  return withPath(stepEnv(withoutCommitGraph(withoutCommandUrls(env)), cwd), cwd, path);
}

/** `env` with the directories `dirs`, relative to `cwd`, first on its PATH. */
function withPath(env: NodeJS.ProcessEnv, cwd: string, dirs: readonly string[]): NodeJS.ProcessEnv {
  if (dirs.length === 0) return env;
  const rest = env.PATH === undefined || env.PATH === "" ? [] : [env.PATH];
  return { ...env, PATH: [...dirs.map((dir) => join(cwd, dir)), ...rest].join(delimiter) };
}

/** When a process started, as the system reports it, and whether it has ended and waits to be reaped (a zombie). */
interface ProcessInfo {
  start: string;
  ended: boolean;
}

function processInfo(pid: number): ProcessInfo | null {
  try {
    // Linux: /proc/<pid>/stat. Field 3 is the state, field 22 the start in clock ticks after boot. The fields are
    // counted after the command name, which is in parentheses and may hold spaces.
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const ticks = fields[19];
    if (ticks !== undefined && ticks !== "") return { start: `ticks ${ticks}`, ended: hasEnded(stat) };
  } catch {
    // No /proc: macOS, or the process is gone.
  }
  const ps = spawnSync(PS, ["-o", "stat=", "-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
    stdio: ["ignore", "pipe", "ignore"],
  });
  const text = ps.status === 0 ? ps.stdout.trim() : "";
  const space = text.indexOf(" ");
  if (space === -1) return null;
  const start = text.slice(space).trim();
  return start === "" ? null : { start, ended: text[0] === "Z" };
}

/**
 * When the process with this id started, as the system reports it, or null when that cannot be read. With the id it
 * names one process: an id the system has given to a later process comes with another start.
 */
export function processStart(pid: number): string | null {
  return processInfo(pid)?.start ?? null;
}

/**
 * True when another process with this id is running and, when `start` is given, started then. The current process is
 * never "another", and a process that has ended and waits to be reaped (a zombie) runs no more. A process whose start
 * cannot be read now is taken to be the recorded one.
 */
export function isAlive(pid: number, start: string | null = null): boolean {
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    // EPERM: the process exists and belongs to someone else.
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  const info = processInfo(pid);
  if (info?.ended) return false;
  return start === null || info === null || info.start === start;
}
