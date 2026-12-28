import { spawnSync } from "node:child_process";
import { gitProgram } from "../git.js";

// How the check port's own parts read git: the bytes it printed, and what it said when it failed.

/** What a read may print: past it the read fails, and the check is not judged. */
const MAX_OUTPUT = 256 * 1024 * 1024;

/** A time limit of a read: past `ms` milliseconds git is killed, and the read throws `message`. */
export interface ReadLimit {
  ms: number;
  message: string;
}

/**
 * git's standard output for `args`, as its bytes, run in `cwd` with `env` as it is. Throws with what git said, or why it
 * said nothing: it did not start, its output passed `limit` bytes, or a signal ended it. A git that passes the limit can
 * still exit 0, its output cut short, so the error counts before the status. With `time`, git is killed past its
 * limit, and the read throws its message.
 */
export function readGit(
  cwd: string,
  env: NodeJS.ProcessEnv,
  args: readonly string[],
  input?: Buffer,
  limit: number = MAX_OUTPUT,
  time?: ReadLimit,
): Buffer {
  const result = spawnSync(gitProgram(env), args, {
    cwd,
    env,
    input,
    encoding: "buffer",
    maxBuffer: limit,
    ...(time === undefined ? {} : { timeout: Math.max(1, time.ms), killSignal: "SIGKILL" as const }),
  });
  if (time !== undefined && (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
    throw new Error(time.message);
  }
  if (result.error === undefined && result.status === 0) return result.stdout;
  const said =
    result.error?.message || result.stderr?.toString().trim() || `exited with ${result.status ?? result.signal}`;
  throw new Error(`git ${args[0]}: ${said.split(/\s*\n\s*/).join(" ")}`);
}

/**
 * Whether `ancestor` is `commit` or in its history, as git reads them in `cwd` with `env` as it is: true when git exits
 * 0, false when it exits 1, null when it did not start, a signal ended it, or it exited otherwise, such as for a commit
 * it cannot read.
 */
export function isAncestor(cwd: string, env: NodeJS.ProcessEnv, ancestor: string, commit: string): boolean | null {
  const args = ["merge-base", "--is-ancestor", ancestor, commit];
  const result = spawnSync(gitProgram(env), args, { cwd, env, stdio: "ignore" });
  if (result.error !== undefined) return null;
  return result.status === 0 ? true : result.status === 1 ? false : null;
}

/** What lists the repository's replace refs, each name with the object it leads to, for a git that runs with `env`. */
export const listsReplaceRefs = (env: NodeJS.ProcessEnv): string[] => [
  "for-each-ref",
  "--format=%(refname) %(objectname)",
  env.GIT_REPLACE_REF_BASE ?? "refs/replace/",
];

/** The fields of a listing git wrote with `-z`, each ended by a NUL. An empty one counts: an attribute can have no value. */
export function nulFields(listing: Buffer): Buffer[] {
  const fields: Buffer[] = [];
  for (let start = 0; start < listing.length; ) {
    const end = listing.indexOf(0, start);
    const stop = end === -1 ? listing.length : end;
    fields.push(listing.subarray(start, stop));
    start = stop + 1;
  }
  return fields;
}
