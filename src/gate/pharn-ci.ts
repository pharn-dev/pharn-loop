import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import type { CheckPort } from "../driver/ports.js";
import { runProcess } from "../process.js";
import { shellWord } from "./shell.js";

// The check after a green round of gate commands: pharn-ci, called as its published command at the version this
// package pins as a dependency, never imported (its packages other than the command are private). It is started with
// node from the dependency's own `bin`, so no other `pharn-ci` on the PATH can stand in for it. Its command is built
// from the run's base commit and coverage path only: no task text and no agent output reaches it. It answers with its
// exit code, 0 pass or warn, 1 fail, 2 a usage or runtime error, and the driver decides from that and the fields the port
// sets. Its JSON report is kept in the run's directory, never read by the driver: the red result of PL1.6 is what will
// hand it to a fix turn. The port reads one thing in it. At entry the work tree is the base, so there is no change to
// measure, and pharn-ci says so with DIFF_UNAVAILABLE: an error, and exit 1, when the base sets a coverage threshold or
// test integrity in block mode. A failed check whose only errors are that one is `noChange`, which the driver accepts
// at entry only.
// pharn-ci only warns when the coverage report is missing or empty, so the port looks for it first and, without one,
// does not start pharn-ci and says so: no round is green without the coverage the gate commands must write. So that the
// report is one this round's commands wrote, not one an earlier round, the base commit or the agent left, the driver
// has the port remove it before the first command of every round (`clearCoverage`). Only a real file inside the
// worktree, its directories' symbolic links resolved, is removed or read: a symbolic link, or a path reached through a
// link out of the worktree, counts as missing.
// The rename to pharn-gate changes this file.

export const PHARN_CI_PACKAGE = "pharn-ci";

/** The version of pharn-ci the run calls: the exact version of the dependency in package.json. */
export const PHARN_CI_VERSION = "0.13.0";

/** Starts the pinned pharn-ci: node, and the `bin` of the dependency. */
export function pharnCiArgv(): [string, ...string[]] {
  const manifestPath = createRequire(import.meta.url).resolve(`${PHARN_CI_PACKAGE}/package.json`);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { bin?: unknown };
  const bins = manifest.bin;
  const bin =
    typeof bins === "string"
      ? bins
      : typeof bins === "object" && bins !== null
        ? (bins as Record<string, unknown>)[PHARN_CI_PACKAGE]
        : undefined;
  if (typeof bin !== "string") throw new Error(`the ${PHARN_CI_PACKAGE} package at ${manifestPath} names no command`);
  return [process.execPath, join(dirname(manifestPath), bin)];
}

/** The arguments of the check: the run's base, a JSON report, and the coverage report the gate commands wrote. */
export function checkArgs(base: string, coverage: string): string[] {
  return ["check", "--base", base, "--format", "json", "--coverage", coverage];
}

/** The check as the run's steps name it, with its pinned version: a command line that `npx` runs as it stands. */
export function checkCommand(base: string, coverage: string): string {
  return [`${PHARN_CI_PACKAGE}@${PHARN_CI_VERSION}`, ...checkArgs(base, coverage)].map(shellWord).join(" ");
}

/** The version the pharn-ci that `argv` starts prints, or null when it does not answer. */
export function installedVersion(argv: readonly [string, ...string[]], env: NodeJS.ProcessEnv): string | null {
  const [program, ...args] = argv;
  const result = spawnSync(program, [...args, "--version"], {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 60_000,
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

/**
 * The check port: pharn-ci started by `argv`, in a process group of its own under its time limit, with no standard
 * input. Its standard output, the JSON report, goes to the report file only, which the step's record names; its
 * standard error goes to the output.
 */
export function createCheckPort(env: NodeJS.ProcessEnv, argv: readonly [string, ...string[]]): CheckPort {
  return {
    clear: clearCoverage,
    run: async (request) => {
      const coverage = reportInside(request.cwd, request.coverage);
      if (coverage === null || !hasReport(coverage)) {
        return {
          spawnError: `the coverage report ${JSON.stringify(request.coverage)} is missing or empty`,
          timedOut: false,
          report: null,
          coverageMissing: true,
          noChange: false,
        };
      }
      const outcome = await runProcess({
        argv: [...argv, ...checkArgs(request.base, request.coverage)],
        cwd: request.cwd,
        env,
        stdin: "ignore",
        output: request.output,
        echoStdout: false,
        onStart: request.onStart,
        transcript: request.reportPath,
        ownGroup: true,
        timeoutMs: request.timeoutMs,
      });
      if (!("exitCode" in outcome)) {
        return {
          spawnError: outcome.spawnError,
          timedOut: false,
          report: null,
          coverageMissing: false,
          noChange: false,
        };
      }
      // A check that printed nothing wrote no report: the empty file is removed, and the step names none.
      let report = outcome.transcript;
      if (report !== null && !hasReport(report)) {
        rmSync(report, { force: true });
        report = null;
      }
      const noChange = !outcome.timedOut && outcome.exitCode === 1 && report !== null && failsForNoChangeOnly(report);
      return { exitCode: outcome.exitCode, timedOut: outcome.timedOut, report, coverageMissing: false, noChange };
    },
  };
}

/** pharn-ci's message for a diff it could not compute, such as one from the base to itself. */
const DIFF_UNAVAILABLE = "DIFF_UNAVAILABLE";

/**
 * True when the JSON report at `path` fails the check for no reason but a diff that could not be computed: its verdict is
 * fail, and every message of level error, one at least, is DIFF_UNAVAILABLE. A report that cannot be read, or that has
 * another error, is false.
 */
export function failsForNoChangeOnly(path: string): boolean {
  let report: unknown;
  try {
    report = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return false;
  }
  if (typeof report !== "object" || report === null) return false;
  const { verdict, messages } = report as { verdict?: unknown; messages?: unknown };
  if (verdict !== "fail" || !Array.isArray(messages)) return false;
  const errors = messages.filter(
    (message) => typeof message !== "object" || message === null || (message as { level?: unknown }).level === "error",
  );
  return errors.length > 0 && errors.every((message) => (message as { code?: unknown }).code === DIFF_UNAVAILABLE);
}

/**
 * Removes the coverage report at `coverage`, relative to `cwd`, when it is a file inside `cwd`: before a round, so the
 * check reads only a report the round's commands wrote. A directory there, or a report outside `cwd`, is left as it is.
 */
export function clearCoverage(request: { cwd: string; coverage: string }): void {
  const path = reportInside(request.cwd, request.coverage);
  if (path === null) return;
  // lstat: a symbolic link is removed itself, never what it points to.
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat !== undefined && !stat.isDirectory()) rmSync(path, { force: true });
}

/**
 * The path of the coverage report at `coverage`, relative to `cwd`, with its directory's symbolic links resolved, when
 * that directory is inside `cwd`; null when it is not, or does not exist, so there is no report there.
 */
function reportInside(cwd: string, coverage: string): string | null {
  if (isAbsolute(coverage)) return null;
  const path = join(cwd, coverage);
  let root: string;
  let dir: string;
  try {
    root = realpathSync(cwd);
    dir = realpathSync(dirname(path));
  } catch {
    return null;
  }
  const inside = relative(root, dir);
  // Outside only when the first component is `..`: a directory named `..cache` is inside.
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return null;
  return join(dir, basename(path));
}

/**
 * True when `path` is a file that is not empty and not a symbolic link. A link is not the report: `stat` would follow
 * it to a file outside the worktree, or to one an earlier round left.
 */
function hasReport(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}
