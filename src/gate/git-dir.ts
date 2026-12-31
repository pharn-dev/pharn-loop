import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { gitProgram, judgeEnv, NO_FETCH, withoutFetch, worktreeEnv } from "../git.js";
import { copyObjects } from "../objects.js";
import { readGit } from "./git-read.js";
import { shellWord } from "./shell.js";

// The git directory the check reads the run through (CORE-1276). The run's worktree shares its git directory with the
// repository, and an agent turn can write there: a setting in `config`, `config.worktree` or a file either includes
// shapes the diff pharn-guard judges, or names a command its git runs (a textconv driver, `core.fsmonitor`), and so do
// `info/attributes` and the index. Turning each one off by its name would miss the next. So pharn-guard, and the check's
// own git calls, get a git directory of their own, made for one check after the last command of the round has ended. It
// takes from the repository what the commits record, the objects and the commit HEAD names, and the list of commits a
// shallow clone was cut at. No configuration is read but what `git init` writes there and SETTINGS: not the
// repository's, the user's or the system's. The objects and the list come from the repository's own git directory, as
// the command line found it, never from one that the work tree's `.git` or the worktree's `commondir` names: a turn can
// write both, and objects there could show other content under the ids the run's commits name. Then the check reads
// a copy of the objects it judges, in its own object directory, that git wrote from their content (readThroughCopy):
// a turn or a gate command can store an object under another object's id in the repository's own objects too.

/**
 * The settings of the check's git directory, after those `git init` wrote, so they win. Each is one git would otherwise
 * take from the machine: the attributes file in the user's home; whether an attribute's pattern matches a path in
 * another letter case, which `git init` sets for the file system of the temporary directory and not the work tree's; the
 * refusal of a path such as `git~1`, which a commit the repository records can hold, and nothing is checked out from
 * this index; and the log of HEAD, for which git would look up the machine's name on the network.
 */
const SETTINGS = `[core]
\tattributesFile = ${devNull}
\tignoreCase = false
\tprotectNTFS = false
\tprotectHFS = false
\tlogAllRefUpdates = false
`;

/** SETTINGS for a git directory that a commit is checked out from: git's own refusals of a path stay on. */
const checkoutSettings = (ignoreCase: boolean): string => `[core]
\tattributesFile = ${devNull}
\tignoreCase = ${ignoreCase}
\tlogAllRefUpdates = false
`;

/** What a git directory that a commit is checked out from needs besides, for the swap check's base tree. */
export interface CheckoutFrom {
  /** Whether the file system the commit is checked out on takes two names in another letter case for one. */
  ignoreCase: boolean;
  /**
   * The names of the filters that the run recorded: a checkout that meets a file in one of them fails. No filter is set up
   * here, and git would else write the pointer or the encrypted bytes that the commit holds in the file's place, with no
   * word, for the tests to read (CORE-1369 has the run's own checkouts convert them).
   */
  filters: readonly string[];
}

/** A git directory made for one check. */
export interface GitDir {
  /** Its path. */
  dir: string;
  /** The environment in which git reads the work tree through it. */
  env: NodeJS.ProcessEnv;
  /** Removes it, as far as it can: what is left in the temporary directory never costs the check its result. */
  remove: () => void;
}

/**
 * Makes the git directory of a check of the work tree whose top is `cwd`, outside the repository: its HEAD is the
 * commit HEAD names now, and its index holds that commit's tree. `repository` is the absolute path of the git directory
 * where the squash reads the run's commits. Throws, with git's message, when git cannot make it, and throws without
 * making anything when git reads the work tree through another git directory than `repository`. With `checkout`, a commit
 * can be checked out from it too, into a worktree of its own: that worktree's record is in this directory, never in the
 * repository's, and git refuses there the paths it refuses everywhere, such as `git~1`.
 */
export function makeGitDir(
  inherited: NodeJS.ProcessEnv,
  cwd: string,
  repository: string,
  checkout: CheckoutFrom | null = null,
): GitDir {
  // Three lines: the format of the objects' ids, the git directory the repository's worktrees share, whose path may
  // itself hold a line break, and HEAD's commit.
  const asked = ["rev-parse", "--show-object-format", "--path-format=absolute", "--git-common-dir", "HEAD"];
  // Read with the repository's configuration, where a turn can name what a fetch starts (CORE-1381).
  const judged = withoutFetch(judgeEnv(worktreeEnv(inherited)));
  const said = readGit(cwd, judged, asked).toString().replace(/\n$/, "");
  const format = said.slice(0, said.indexOf("\n"));
  const head = said.slice(said.lastIndexOf("\n") + 1);
  const shared = said.slice(format.length + 1, -head.length - 1);
  const same = identity(shared);
  if (same === null || same !== identity(repository)) {
    throw new Error(
      `git reads the work tree through the git directory ${JSON.stringify(shared)}, not through the repository's, ` +
        JSON.stringify(repository),
    );
  }
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-git-"));
  const remove = (): void => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // A process left running can still write there. No later check reads this directory.
    }
  };
  try {
    // No variable of git's own but these: one such as GIT_CONFIG_COUNT would set what the files no longer can.
    const own: NodeJS.ProcessEnv = {
      ...Object.fromEntries(Object.entries(judged).filter(([name]) => !name.startsWith("GIT_"))),
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ATTR_NOSYSTEM: "1",
      // The configuration here names no remote to fetch from: the variables alone, as for every git of the driver.
      ...NO_FETCH,
    };
    readGit(dir, own, ["init", "--quiet", "--bare", "--template=", `--object-format=${format}`, dir]);
    // The commits a shallow clone was cut at: git would look for their parents, which the clone does not hold.
    if (existsSync(join(repository, "shallow"))) copyFileSync(join(repository, "shallow"), join(dir, "shallow"));
    appendFileSync(join(dir, "config"), checkout === null ? SETTINGS : checkoutSettings(checkout.ignoreCase));
    for (const name of checkout?.filters ?? []) {
      // git finds the names it is given here as they are: they come from a configuration git read.
      for (const [key, value] of [
        ["smudge", "exit 1"],
        ["required", "true"],
      ] as const) {
        readGit(dir, own, ["config", "--file", join(dir, "config"), `filter.${name}.${key}`, value]);
      }
    }
    // The work tree by the name a program started in it gets: `cwd` can name it in another letter case or Unicode form,
    // and the absolute paths of a coverage report would then match no file. Asked through this directory, since a turn
    // can set `core.worktree` in the repository's.
    const here = judgeEnv({ ...own, GIT_DIR: dir, GIT_WORK_TREE: "." });
    const top = readGit(cwd, here, ["rev-parse", "--show-toplevel"]).toString().replace(/\n$/, "");
    const env = judgeEnv({
      ...own,
      ...pinnedGit(own, join(dir, "bin")),
      GIT_DIR: dir,
      GIT_WORK_TREE: top,
      GIT_OBJECT_DIRECTORY: join(repository, "objects"),
    });
    readGit(dir, env, ["update-ref", "--no-deref", "HEAD", head]);
    readGit(dir, env, ["read-tree", head]);
    return { dir, env, remove };
  } catch (error) {
    remove();
    throw error;
  }
}

/**
 * `git` reading the run through a copy of the objects it is judged on, the base's and HEAD's trees and the commits
 * between them, that git wrote from their content into the check's own object directory (CORE-1344): an object an agent
 * turn or a gate command stored under another object's id in the repository is not read under that id. The base, and
 * each commit at the boundary of the commits from it to HEAD, is added to the commits a shallow clone was cut at, so no
 * commit before it is read: a turn could store a commit under the id of one before the base, with the turn's own commit
 * as its parent, and so move the merge base. `git`'s index is read again from HEAD through the copy. The ids the copy
 * lacks when it names any whose content is not their id's (`mismatched`); else `git`, with the ids the repository does
 * not hold, which the copy lacks and nothing fetched (`missing`), for the caller to refuse once its own reads that
 * name them have said so. A base that names no commit is passed over: the check then says so itself, as pharn-guard
 * resolves `<base>^{commit}` the same way in the same git and exits 2 when it cannot; a check not judged here would
 * change that result. `cwd` is the top of the work tree. Throws, with git's message, when git cannot make the copy, and
 * when the git that resolves the base did not start or a signal ended it.
 */
export async function readThroughCopy(
  git: GitDir,
  cwd: string,
  base: string,
): Promise<{ git: GitDir; missing: string[] } | { mismatched: string[] }> {
  const commit = spawnSync(
    gitProgram(git.env),
    ["rev-parse", "--verify", "--quiet", "--end-of-options", `${base}^{commit}`],
    {
      cwd,
      env: git.env,
      encoding: "utf8",
    },
  );
  // A git that did not start, or that a signal ended, has not said the base names no commit: the copy is not made.
  if (commit.error !== undefined) throw new Error(`git rev-parse: ${commit.error.message}`);
  if (commit.signal !== null) throw new Error(`git rev-parse: ended by ${commit.signal}`);
  if (commit.status !== 0) return { git, missing: [] };
  const from = commit.stdout.trim();
  const head = readGit(cwd, git.env, ["rev-parse", "--verify", "HEAD^{commit}"]).toString().trim();
  const objects = join(git.dir, "objects");
  const env = { ...git.env, GIT_OBJECT_DIRECTORY: objects };
  const copy = await copyObjects({
    from: { cwd, env: git.env },
    to: { cwd: git.dir, env },
    commits: [from, head],
    history: { base: from, head },
  });
  if (copy.mismatched.length > 0) return { mismatched: copy.mismatched };
  const cut = [...new Set([from, ...copy.boundary])];
  appendFileSync(join(git.dir, "shallow"), cut.map((id) => `${id}\n`).join(""));
  readGit(git.dir, env, ["read-tree", head]);
  return { git: { ...git, env }, missing: copy.missing };
}

/**
 * The device and inode of the file at `path`, or null when it cannot be read. Two paths that name one directory, in
 * another letter case or through a symbolic link, give the same.
 */
function identity(path: string): string | null {
  try {
    const { dev, ino } = statSync(path, { bigint: true });
    return `${dev}:${ino}`;
  } catch {
    return null;
  }
}

/**
 * Where Node looks a program up when the environment it is started with has no PATH (Node's child_process docs).
 */
const NO_PATH_SEARCH = ["/usr/bin", "/bin"].join(delimiter);

/**
 * The PATH of `env` with the directory `bin` first, made here to hold one program, `git`, which runs gitProgram: so
 * pharn-guard, which starts git by its name, runs the git whose version was read. A script, not a symbolic link: a git
 * that looks for its own programs next to itself, as Apple's does, does not find them from a link. It gives that git the
 * PATH of `env`, without `bin`: a git that is itself a wrapper, and starts the next git of the PATH, would otherwise
 * start the script again, without end. For an `env` with no PATH, nothing is set while git is the one in the system's
 * own directories; when it is the git a run's state names (useRecordedGit), `bin` comes before the directories Node
 * searches then, NO_PATH_SEARCH, and that git runs with no PATH, as it would have.
 *
 * Throws when that PATH does not lead to the script: a program started by its name would pass over it, with no word, and
 * run the next git. That it starts is known once the caller's own reads have gone through it.
 */
function pinnedGit(env: NodeJS.ProcessEnv, bin: string): { PATH?: string } {
  const git = gitProgram(env);
  if (env.PATH === undefined && !isAbsolute(git)) return {};
  const script = join(bin, "git");
  mkdirSync(bin);
  const path = env.PATH === undefined ? "unset PATH" : `PATH=${shellWord(env.PATH)}`;
  const text = `#!/bin/sh\n${path}\nexec ${shellWord(git)} "$@"\n`;
  writeFileSync(script, text, { mode: 0o755 });
  const PATH = [bin, env.PATH ?? NO_PATH_SEARCH].join(delimiter);
  if (gitProgram({ PATH }) !== script) {
    throw new Error(
      `pharn-guard would not run the git at ${JSON.stringify(script)}: the temporary directory is mounted noexec, ` +
        "has a colon in its path or is in a run's worktree. Set TMPDIR to another one",
    );
  }
  return { PATH };
}
