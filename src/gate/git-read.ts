import { spawnSync } from "node:child_process";
import { gitProgram } from "../git.js";

// How the check port's own parts read git: the bytes it printed, and what it said when it failed.

/** What a read may print: past it the read fails, and the check is not judged. */
const MAX_OUTPUT = 256 * 1024 * 1024;

/**
 * git's standard output for `args`, as its bytes, run in `cwd` with `env` as it is. Throws with what git said, or why it
 * said nothing: it did not start, its output passed `limit` bytes, or a signal ended it. A git that passes the limit can
 * still exit 0, its output cut short, so the error counts before the status.
 */
export function readGit(
  cwd: string,
  env: NodeJS.ProcessEnv,
  args: readonly string[],
  input?: Buffer,
  limit: number = MAX_OUTPUT,
): Buffer {
  const result = spawnSync(gitProgram(env), args, { cwd, env, input, encoding: "buffer", maxBuffer: limit });
  if (result.error === undefined && result.status === 0) return result.stdout;
  const said =
    result.error?.message || result.stderr?.toString().trim() || `exited with ${result.status ?? result.signal}`;
  throw new Error(`git ${args[0]}: ${said.split(/\s*\n\s*/).join(" ")}`);
}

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
