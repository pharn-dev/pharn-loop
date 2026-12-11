import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { CheckPort } from "../driver/ports.js";
import { runProcess } from "../process.js";

// The check after a green round of gate commands: pharn-ci, called as its published command at the version this
// package pins as a dependency, never imported (its packages other than the command are private). It is started with
// node from the dependency's own `bin`, so no other `pharn-ci` on the PATH can stand in for it. Its command is built
// from the run's base commit and coverage path only: no task text and no agent output reaches it. It answers with its
// exit code, 0 pass or warn, 1 fail, 2 a usage or runtime error, and the driver decides from that alone; its JSON report
// is kept in the run's directory for the fix turn. The rename to pharn-gate changes this file.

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
    run: async (request) => {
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
      if (!("exitCode" in outcome)) return { spawnError: outcome.spawnError, timedOut: false, report: null };
      return { exitCode: outcome.exitCode, timedOut: outcome.timedOut, report: outcome.transcript };
    },
  };
}

/** `word` as one word for sh: as it is when it holds only safe characters, else in single quotes. */
function shellWord(word: string): string {
  if (word !== "" && /^[\w@%+=:,./-]+$/.test(word)) return word;
  return `'${word.replaceAll("'", `'\\''`)}'`;
}
