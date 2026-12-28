import { spawn } from "node:child_process";
import { onTestFinished } from "vitest";
import { LET_END } from "../../src/left-running.js";

// A step's result does not count while a process runs that may be its own and is not shown to be (src/left-running.ts). A
// step of another test file, running at the same time, sees the processes a test leaves so, and gives each a minute
// to end by itself. So a test that leaves one gives it half a second, kills it, and is done long before that.

/**
 * For the test that calls it: what is not told gets half a second to end by itself, until the function it gives is called.
 * A test does that before a step whose result has to count: what a test of another file leaves meanwhile, on Linux with
 * no mark that says whose it is, gets its minute again then.
 */
export function letEndSoon(): () => void {
  const { ms } = LET_END;
  LET_END.ms = 500;
  const again = (): void => {
    LET_END.ms = ms;
  };
  onTestFinished(again);
  return again;
}

/** The same for a built binary started with this environment. */
export const endsSoon = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
  ...env,
  NODE_OPTIONS: `${env.NODE_OPTIONS ?? ""} --import=${new URL("./let-end-soon.mjs", import.meta.url).href}`.trim(),
});

/** What the steps of `otherDriver` have: a nice value on macOS, a limit on file locks on Linux. */
const OTHERS = process.platform === "linux" ? 2 ** 40 + 5 : 19;

/** A shell command after which its shell, and what that starts, has `mark`. */
export const takesMark = (mark: number): string =>
  process.platform === "linux"
    ? `ulimit -w ${mark} 2> /dev/null || ulimit -x ${mark}`
    : `renice ${mark} -p $$ > /dev/null`;

/**
 * The same with the mark that `otherDriver` shows. Only for the test file that plays that one: while it runs, every driver of
 * the machine takes a process with this mark for the other's, and does not name it.
 */
export const TAKES_ANOTHERS_MARK = takesMark(OTHERS);

/** A shell command that gives it to the process whose id the shell word `pid` holds. */
export const givesAnothersMark = (pid: string, mark: number | string = OTHERS): string =>
  process.platform === "linux"
    ? `prlimit --pid ${pid} --locks=${mark}:${mark}`
    : `renice ${mark} -p ${pid} > /dev/null`;

/**
 * A shell command of a step that leaves `program`, as a shell reads it, in a session of its own, without what shows whose it
 * is, and writes its id to `file`. It does nothing once that is there.
 */
export const leavesOne = (file: string, program = "sleep 60"): string =>
  `[ -e ${file} ] || (ulimit -w 7 2> /dev/null || ulimit -x 7 2> /dev/null; exec 3<&-; ` +
  `perl -e 'use POSIX; exit if fork; setsid; open my $f, ">", shift; print $f $$; close $f; exec @ARGV' ${file} ${program} > /dev/null 2>&1; ` +
  `until [ -s ${file} ]; do sleep 0.02; done)`;

/** Plays another driver that runs meanwhile: the process it keeps with the mark of its steps, by its id. */
export function otherDriver(): number | undefined {
  const shows = `${TAKES_ANOTHERS_MARK}; exec /bin/sh -c 'read -r _' pharn-loop-mark ${OTHERS}`;
  const child = spawn("/bin/sh", ["-c", shows], { stdio: ["pipe", "ignore", "ignore"] });
  // It ends with the test's process at the latest, once its input does.
  child.unref();
  return child.pid;
}
