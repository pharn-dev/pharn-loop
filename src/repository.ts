import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";

// Where the repository of a directory is, found from its files alone: no git is started (CORE-1366). `resume`, `answer`,
// `clean` and `status` run the git that a run's state names, and the state is in the repository. A git of the PATH asked
// where that is would run first, as the user: one an agent turn put in an earlier directory of the PATH, such as the
// checkout's node_modules/.bin, could name itself in the state then, and judge the run.
//
// It finds what git finds (gitrepository-layout, and GIT_DIR in git's manual), with two differences, since it reads no
// configuration: `core.worktree` does not move the root, and a GIT_DIR that names a bare repository is not refused. Nor
// does it stop at the edge of a file system, or ask who owns the repository (`safe.directory`): the run's git asks that.
// An entry it cannot read, but for a ceiling, is an error, where git can pass over it.
// A wrong answer, or one that a file a turn wrote leads to, goes no further than here: a run's seal is kept under a name
// made from the git common directory (src/run-seal.ts), so a state found in another one is refused. That name is made from
// the path as it is spelled, so a path a file names keeps its spelling here, as in git (`realpathSync`, not `native`):
// where the file system takes two spellings for one, such as `Main` and `main` on macOS, `run` asked git and kept that one.

/** The repository a command runs in. */
export interface Repository {
  /**
   * The top of the work tree, symbolic links resolved. With GIT_DIR set, the work tree GIT_WORK_TREE names, or else the
   * directory the command runs in.
   */
  root: string;
  /** The absolute path of the git common directory. In a linked worktree it is the main `.git`. */
  commonDir: string;
}

/**
 * The most bytes a `HEAD`, a `.git` file or a `commondir` file is read of: more than the longest path macOS or Linux
 * opens. git reads 1 MiB, which the patterns below take minutes over when it is all line ends.
 */
const MAX_POINTER_BYTES = 8 * 1024;

/**
 * The repository `cwd` is in, in the environment `env`: the one GIT_DIR names, or the first a `.git` leads to from `cwd`
 * up, below any directory GIT_CEILING_DIRECTORIES names. Throws, saying why, when there is none, when `cwd` is in a git
 * directory rather than a work tree, when a `.git` file names no git directory, and when a file cannot be read.
 */
export function findRepository(cwd: string, env: NodeJS.ProcessEnv): Repository {
  const here = realpathSync.native(cwd);
  const workTree = env.GIT_WORK_TREE;
  const named = workTree === undefined || workTree === "" ? null : realpathSync(resolve(here, workTree));
  if (env.GIT_DIR !== undefined) {
    const gitDir = env.GIT_DIR === "" ? null : followed(resolve(here, env.GIT_DIR));
    const commonDir = gitDir === null ? null : commonDirOf(gitDir, here, env);
    if (commonDir === null) {
      throw new Error(`cannot find the repository: GIT_DIR names no git directory: ${JSON.stringify(env.GIT_DIR)}`);
    }
    return { root: named ?? here, commonDir };
  }
  const ceilings = (env.GIT_CEILING_DIRECTORIES ?? "").split(delimiter).filter(isAbsolute).flatMap(ceilingAt);
  for (let dir = here; ; dir = dirname(dir)) {
    const at = join(dir, ".git");
    const gitDir = followed(at);
    const commonDir = gitDir === null ? null : commonDirOf(gitDir, here, env);
    if (commonDir !== null) return { root: named ?? dir, commonDir };
    // git passes over a directory named .git that is no git directory, and stops at such a file.
    if (gitDir !== at) throw new Error(`cannot find the repository: ${at} names no git directory`);
    if (commonDirOf(dir, here, env) !== null) {
      throw new Error(`not inside a git work tree: ${dir} is a git directory`);
    }
    const above = dirname(dir);
    if (above === dir || ceilings.includes(above)) {
      throw new Error(`not inside a git work tree: no git repository at ${here} or above it`);
    }
  }
}

/** The directory a ceiling names, symbolic links resolved. None when it cannot be read: git leaves such a ceiling out. */
function ceilingAt(path: string): string[] {
  try {
    return [realpathSync.native(path)];
  } catch {
    return [];
  }
}

/**
 * The git directory `at` leads to: the one a file there names after `gitdir: `, relative to the file's directory, with
 * its symbolic links resolved, or null when it names none or one that is not there. `at` itself when no file is there.
 */
function followed(at: string): string | null {
  if (!(statOf(at)?.isFile() ?? false)) return at;
  const path = /^gitdir: (.+?)[\r\n]*$/s.exec(textOf(at) ?? "")?.[1];
  if (path === undefined) return null;
  // The directory's own links first: `resolve` drops a `..` and the name before it, which may be one.
  const gitDir = resolve(realpathSync(dirname(at)), path);
  return statOf(gitDir) === null ? null : realpathSync(gitDir);
}

/**
 * The git common directory of the git directory `gitDir`: GIT_COMMON_DIR, relative to `cwd`, or what its `commondir` file
 * names, relative to `gitDir`, its links resolved, or else itself. Null when `gitDir` is no git directory: it holds no
 * `HEAD` git reads, or its common directory lacks `objects` or `refs`.
 */
function commonDirOf(gitDir: string, cwd: string, env: NodeJS.ProcessEnv): string | null {
  if (!isHead(join(gitDir, "HEAD"))) return null;
  const file = textOf(join(gitDir, "commondir"))?.replace(/[\r\n]+$/, "");
  let shared = gitDir;
  if (env.GIT_COMMON_DIR) shared = resolve(cwd, env.GIT_COMMON_DIR);
  else if (file !== undefined) shared = resolve(realpathSync(gitDir), file);
  if (!isDirectory(join(shared, "objects")) || !isDirectory(join(shared, "refs"))) return null;
  return shared === gitDir ? gitDir : realpathSync(shared);
}

/**
 * The text of the regular file at `path`, or null when none is there, or one of more than MAX_POINTER_BYTES. Opened
 * without blocking: a process a turn left running can put a FIFO in the git directory, which must not hold the command.
 */
function textOf(path: string): string | null {
  const fd = absentAsNull(() => openSync(path, constants.O_RDONLY | constants.O_NONBLOCK));
  if (fd === null) return null;
  try {
    const stat = fstatSync(fd);
    return stat.isFile() && stat.size <= MAX_POINTER_BYTES ? readFileSync(fd, "utf8") : null;
  } finally {
    closeSync(fd);
  }
}

/**
 * True when `path` is a `HEAD` as git reads one: a file that names a ref or a commit, or a symbolic link to a ref, which
 * may lead nowhere, as in an old repository. A directory `head`, where the file system takes it for `HEAD`, is none.
 */
function isHead(path: string): boolean {
  const stat = absentAsNull(() => lstatSync(path));
  if (stat === null) return false;
  if (stat.isSymbolicLink()) return readlinkSync(path).startsWith("refs/");
  return /^(?:ref:\s*refs\/|[0-9a-fA-F]{40})/.test(textOf(path) ?? "");
}

function isDirectory(path: string): boolean {
  return statOf(path)?.isDirectory() ?? false;
}

function statOf(path: string) {
  return absentAsNull(() => statSync(path));
}

/** What `read` returns, or null when nothing is at the path it reads. Any other error is thrown: it says nothing of that. */
function absentAsNull<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}
