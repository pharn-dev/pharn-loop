import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { judgeEnv, worktreeEnv } from "../git.js";
import { readGit } from "./git-read.js";

// The git directory the check reads the run through (CORE-1276). The run's worktree shares its git directory with the
// repository, and an agent turn can write there: a setting in `config`, `config.worktree` or a file either includes
// shapes the diff pharn-guard judges, or names a command its git runs (a textconv driver, `core.fsmonitor`), and so do
// `info/attributes` and the index. Turning each one off by its name would miss the next. So pharn-guard, and the check's
// own git calls, get a git directory of their own, made for one check after the last command of the round has ended. It
// takes from the repository what the commits record, the objects and the commit HEAD names, and the list of commits a
// shallow clone was cut at. No configuration is read but what `git init` writes there: not the repository's, the
// user's or the system's.

/** A git directory made for one check. */
export interface GitDir {
  /** Its path. */
  dir: string;
  /** The environment in which git reads the work tree through it. */
  env: NodeJS.ProcessEnv;
  /** Removes it. */
  remove: () => void;
}

/**
 * Makes the git directory of a check of the work tree whose top is `cwd`, outside the repository: its HEAD is the
 * commit HEAD names now, and its index holds that commit's tree. Throws, with git's message, when git cannot make it.
 */
export function makeGitDir(inherited: NodeJS.ProcessEnv, cwd: string): GitDir {
  // Three lines: the format of the objects' ids, the git directory the repository's worktrees share, whose path may
  // itself hold a line break, and HEAD's commit.
  const asked = ["rev-parse", "--show-object-format", "--path-format=absolute", "--git-common-dir", "HEAD"];
  const judged = judgeEnv(worktreeEnv(inherited));
  const said = readGit(cwd, judged, asked).toString().replace(/\n$/, "");
  const format = said.slice(0, said.indexOf("\n"));
  const head = said.slice(said.lastIndexOf("\n") + 1);
  const shared = said.slice(format.length + 1, -head.length - 1);
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-git-"));
  const remove = (): void => rmSync(dir, { recursive: true, force: true });
  try {
    // No variable of git's own but these: one such as GIT_CONFIG_COUNT would set what the files no longer can.
    const own: NodeJS.ProcessEnv = {
      ...Object.fromEntries(Object.entries(judged).filter(([name]) => !name.startsWith("GIT_"))),
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ATTR_NOSYSTEM: "1",
    };
    readGit(dir, own, ["init", "--quiet", "--bare", "--template=", `--object-format=${format}`, dir]);
    // The commits a shallow clone was cut at: git would look for their parents, which the clone does not hold.
    if (existsSync(join(shared, "shallow"))) copyFileSync(join(shared, "shallow"), join(dir, "shallow"));
    // Without this git reads the attributes file in the user's home.
    readGit(dir, own, ["config", "--file", join(dir, "config"), "core.attributesFile", devNull]);
    const env = judgeEnv({ ...own, GIT_DIR: dir, GIT_WORK_TREE: cwd, GIT_OBJECT_DIRECTORY: join(shared, "objects") });
    readGit(dir, env, ["update-ref", "--no-deref", "HEAD", head]);
    readGit(dir, env, ["read-tree", head]);
    return { dir, env, remove };
  } catch (error) {
    remove();
    throw error;
  }
}
