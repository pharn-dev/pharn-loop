import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { CHECK_TIMEOUT_MS } from "./driver/gate-timeout.js";
import type { ObjectCopy } from "./driver/ports.js";
import { readGit } from "./gate/git-read.js";
import { gitProgram, judgeEnv, NO_FETCH, worktreeEnv } from "./git.js";

// The objects a run is judged on, copied by git from their content (CORE-1344). git reads an object by the id it is
// stored under, a loose object's path or a pack's index, and does not hash its content again: an object written under
// another object's id shows that content to every git that reads the id, and `git add` keeps it, since an object is
// there under that id. An agent turn or a gate command can write one to the repository's objects. Hashing them where
// they are is not enough: with two copies under one id, which one a git process reads depends on its version, and may
// depend on the read (measurements/object-copy.md). So the objects of the commits a run is judged on are copied: `git pack-objects` reads them, and
// `git index-pack` writes them to another object directory under the ids it computes from their content. An object
// whose content is not its id's lands there under its true id, and the id it was stored under is missing. Whatever
// copy pack-objects read, the copy holds no other content under an id. Nothing is fetched for an object the repository
// lacks, as a partial clone does: it is named as missing. A fetch would read the promisor remote, its upload-pack and
// its transport from configuration an agent turn can write, so the repository's objects are read through a git
// directory of the copy's own, with none of the repository's configuration, and with no lazy fetch and no transport
// allowed.

/** Where git runs, and the environment it runs in. */
export interface GitAt {
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface CopyRequest {
  /** The repository the objects are read from. */
  from: GitAt;
  /** The repository whose object directory the copy is written to. Its objects are read back as git holds them there. */
  to: GitAt;
  /** The commits whose objects are copied: each commit, and every tree and blob of its tree. */
  commits: readonly string[];
  /** The trees whose objects are copied too: each tree, and every tree and blob in it. */
  trees?: readonly string[];
  /** False to copy the commits and the trees alone, with no blob: what a comparison of paths reads. True by default. */
  blobs?: boolean;
  /** Also the commits of `base..head`, without their trees, and those at its boundary, which the range leaves out. */
  history?: { base: string; head: string };
  /**
   * The most milliseconds every git call of the copy takes together: past it, git is killed and the copy throws.
   * CHECK_TIMEOUT_MS by default, the fixed limit the driver already gives the check, which reads these same objects,
   * and about 77 times the slowest copy measured, 7.8 s for 80,000 files and 1 GB (measurements/object-copy.md).
   */
  limitMs?: number;
}

export interface Copied {
  /** The ids listed in `from` that the copy does not hold: their objects' content is not their id's. */
  mismatched: string[];
  /** The ids of objects `commits` and `trees` name that `from` does not hold, which nothing fetched: not copied. */
  missing: string[];
  /** The commits at the boundary of `history`: their parents are not copied. Empty without it. */
  boundary: string[];
}

/**
 * Copies the objects `request` names from `from` to `to`, through a pack that `to` indexes from the objects' content. A
 * submodule's commit is not copied: its objects are in the submodule's own repository. An object `from` lacks is
 * named in `missing`, with nothing fetched for it: git reads `from` and writes `to` with no lazy fetch and no transport
 * allowed. Throws, with git's message, when git cannot list, pack or index them, when a commit of `commits` or a tree
 * of `trees` is not in `from`, and when the copy passes its limit (`limitMs`), git then killed.
 */
export async function copyObjects(request: CopyRequest): Promise<Copied> {
  const { commits, trees = [], blobs = true, history, limitMs = CHECK_TIMEOUT_MS } = request;
  const from = { ...request.from, env: { ...request.from.env, ...NO_FETCH } };
  const to = { ...request.to, env: { ...request.to.env, ...NO_FETCH } };
  const reads = from.env;
  const deadline = Date.now() + limitMs;
  const limit = {
    at: deadline,
    message: (command: string) => `git ${command} was killed at the copy's limit of ${seconds(limitMs)}`,
  };
  /** git's output for `args` in `at`, killed at the copy's limit. */
  const read = (at: GitAt, args: readonly string[]): Buffer => {
    const left = deadline - Date.now();
    const message = limit.message(args[0] ?? "");
    if (left <= 0) throw new Error(message);
    return readGit(at.cwd, at.env, args, undefined, undefined, { ms: left, message });
  };
  const named = [...commits, ...trees];
  // A commit or a tree `from` lacks is an error, not an object to pass over: the listing below prints it as missing.
  read(from, ["rev-list", "--no-walk", "--end-of-options", ...named, "--"]);
  const filter = blobs ? [] : ["--filter=blob:none"];
  const list = ["rev-list", "--objects", "--no-object-names", "--no-walk", "--missing=print", ...filter];
  // A missing object is printed with a "?" before it: not copied, and named.
  const listed: string[] = [];
  const missing: string[] = [];
  for (const line of lines(read(from, [...list, "--end-of-options", ...named, "--"]))) {
    if (line.startsWith("?")) missing.push(line.slice(1));
    else listed.push(line);
  }
  const boundary: string[] = [];
  if (history !== undefined) {
    const range = ["rev-list", "--boundary", "--end-of-options", `${history.base}..${history.head}`, "--"];
    for (const line of lines(read(from, range))) {
      if (line.startsWith("-")) boundary.push(line.slice(1));
      listed.push(line.startsWith("-") ? line.slice(1) : line);
    }
  }
  const ids = [...new Set(listed)];
  await pack(from.cwd, reads, to, ids, limit);
  const held = new Set(lines(read(to, ["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"])));
  return { mismatched: ids.filter((id) => !held.has(id)), missing: [...new Set(missing)], boundary };
}

/** `ms` milliseconds in seconds, as a limit is named. */
function seconds(ms: number): string {
  return `${ms / 1000}s`;
}

/** The lines of what git printed, without the empty one after the last line break. */
function lines(printed: Buffer): string[] {
  return printed
    .toString("latin1")
    .split("\n")
    .filter((line) => line !== "");
}

/**
 * Writes `ids`, objects of the repository git reads in `cwd` with `env`, into the object directory of `to`: `git
 * pack-objects` packs them, and `git index-pack` reads the pack as it comes and names each object by the hash of its
 * content. Both end when either fails, and both are killed at `limit.at`, a time as Date.now() gives it.
 */
async function pack(
  cwd: string,
  env: NodeJS.ProcessEnv,
  to: GitAt,
  ids: readonly string[],
  limit: { at: number; message: (command: string) => string },
): Promise<void> {
  const packing = ["pack-objects", "--stdout", "--delta-base-offset", "-q"];
  const indexing = ["index-pack", "--stdin"];
  const packer = spawn(gitProgram(env), packing, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const indexer = spawn(gitProgram(to.env), indexing, { cwd: to.cwd, env: to.env, stdio: ["pipe", "ignore", "pipe"] });
  const said = { packer: "", indexer: "" };
  packer.stderr.on("data", (chunk: Buffer) => {
    said.packer += chunk.toString();
  });
  indexer.stderr.on("data", (chunk: Buffer) => {
    said.indexer += chunk.toString();
  });
  // A git that ended early closes its end: what it said is read from its exit, not from a failed write. An index-pack
  // that ended takes the pack's pipe down with it, so pack-objects is not left writing to a pipe nobody reads.
  packer.stdin.on("error", () => {});
  indexer.stdin.on("error", () => {});
  pipeline(packer.stdout, indexer.stdin).catch(() => {});
  // And one that is not writing at that moment, such as one still reading the objects, is killed.
  indexer.on("exit", (code) => {
    if (code !== 0) packer.kill("SIGKILL");
  });
  // A git that did not start, for want of a file descriptor or a program, has no exit: the other is killed, so that it
  // is not left running past the copy, and the copy waits for both to close.
  const stop = (): void => {
    packer.kill("SIGKILL");
    indexer.kill("SIGKILL");
  };
  packer.on("error", stop);
  indexer.on("error", stop);
  const killed: { late: string | null } = { late: null };
  const timer = setTimeout(
    () => {
      killed.late = limit.message(
        packer.exitCode === null && packer.signalCode === null ? "pack-objects" : "index-pack",
      );
      packer.kill("SIGKILL");
      indexer.kill("SIGKILL");
    },
    Math.max(0, limit.at - Date.now()),
  );
  packer.stdin.end(ids.map((id) => `${id}\n`).join(""));
  const [packed, indexed] = await Promise.all([ended(packer), ended(indexer)]);
  clearTimeout(timer);
  if (killed.late !== null) throw new Error(killed.late);
  if (packed.error !== null) throw new Error(`git pack-objects: ${packed.error.message}`);
  if (indexed.error !== null) throw new Error(`git index-pack: ${indexed.error.message}`);
  // A packer that failed leaves the indexer an incomplete pack, and an indexer that failed may end the packer with a
  // signal: the first that failed with an exit code of its own says why.
  if (packed.code !== 0 && packed.code !== null) throw failure("pack-objects", said.packer, packed);
  if (indexed.code !== 0) throw failure("index-pack", said.indexer, indexed);
  if (packed.code !== 0) throw failure("pack-objects", said.packer, packed);
}

/** How a process ended: its exit code, or the signal that ended it, and the error it had when it did not start. */
interface Ended {
  code: number | null;
  signal: NodeJS.Signals | null;
  error: Error | null;
}

/** Resolves once `child` has ended and its output is closed, also when it did not start: Node closes it then too. */
function ended(child: ReturnType<typeof spawn>): Promise<Ended> {
  return new Promise((resolve) => {
    let error: Error | null = null;
    child.on("error", (failed) => {
      error ??= failed;
    });
    child.on("close", (code, signal) => resolve({ code, signal, error }));
  });
}

/** The error of a git `command` that failed, with what it said, or how it ended when it said nothing. */
function failure(command: string, said: string, how: Ended): Error {
  const why = said.trim() || `exited with ${how.code ?? how.signal}`;
  return new Error(`git ${command}: ${why.split(/\s*\n\s*/).join(" ")}`);
}

/**
 * The environment of a git that reads only the repository `GIT_DIR` names: no variable of git's own from `judged` but
 * those that judgeEnv set, and no configuration but that repository's.
 */
export function ownGitEnv(judged: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return judgeEnv({
    ...Object.fromEntries(Object.entries(judged).filter(([name]) => !name.startsWith("GIT_"))),
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
  });
}

/** The hash of object ids `ids`, each a full id in hexadecimal: SHA-1 for 40 digits, SHA-256 for 64. Throws otherwise. */
function objectFormat(ids: readonly string[]): "sha1" | "sha256" {
  const lengths = new Set(ids.map((id) => (/^[0-9a-f]+$/.test(id) ? id.length : 0)));
  const [length] = lengths;
  if (lengths.size === 1 && length === 40) return "sha1";
  if (lengths.size === 1 && length === 64) return "sha256";
  throw new Error(`not object ids of one format: ${ids.join(", ")}`);
}

/**
 * A copy of the objects of `commits` and `trees`, each a full object id, read from the repository whose git directory
 * is `repository`, in an object directory made for it outside the repository. The repository's objects are read
 * through that directory, so none of the repository's configuration is: not its promisor remote, its `pack.*` settings
 * or a file an `include.path` names. Its alternates are. The format of the objects comes from the length of the ids.
 * With `blobs` false, it holds the commits and the trees alone. Throws, with git's message, when git cannot make it, and
 * leaves nothing behind.
 */
export async function copyRepositoryObjects(
  inherited: NodeJS.ProcessEnv,
  repository: string,
  commits: readonly string[],
  trees: readonly string[] = [],
  limitMs: number = CHECK_TIMEOUT_MS,
  blobs = true,
): Promise<ObjectCopy> {
  const format = objectFormat([...commits, ...trees]);
  const judged = judgeEnv(worktreeEnv(inherited));
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-objects-"));
  const remove = (): void => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // A process left running can still write there. Nothing reads this directory again.
    }
  };
  try {
    const own = { ...ownGitEnv(judged), ...NO_FETCH };
    readGit(dir, own, ["init", "--quiet", "--bare", "--template=", `--object-format=${format}`, dir]);
    // Both through the copy's own git directory: the repository's objects, its alternates included, and none of its
    // configuration.
    const from = { cwd: dir, env: { ...own, GIT_DIR: dir, GIT_OBJECT_DIRECTORY: join(repository, "objects") } };
    const to = { cwd: dir, env: { ...own, GIT_DIR: dir } };
    const { mismatched, missing } = await copyObjects({ from, to, commits, trees, blobs, limitMs });
    return { objects: join(dir, "objects"), mismatched, missing, remove };
  } catch (error) {
    remove();
    throw error;
  }
}
