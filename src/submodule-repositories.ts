import {
  accessSync,
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { configRecords } from "./conversions.js";

// The git directories of the submodules a run's worktree checks out, `.git/worktrees/<id>/modules/`, as a round leaves
// them for the setup command (CORE-1375). They are the run's own, and an agent turn or a gate command can write them: a
// hook, a filter, a `core.fsmonitor` or a `submodule.<name>.update` there names a program that the setup command's
// `git submodule update` starts. Before the entry round there was none, and the setup command had git clone each. So
// each is made again as git clones one, its objects, refs and remotes kept, so that nothing is fetched twice and no commit
// made there is lost.

/** What stays of a repository as it is: its objects and refs, and the repositories of its own submodules, read next. */
const KEPT = new Set(["HEAD", "objects", "refs", "packed-refs", "reftable", "shallow", "logs", "lfs", "modules"]);

/**
 * The settings that stay: how the repository is stored, where its work tree is, and its remotes, as `git clone` writes
 * them; and the URL of each of its own submodules, as `git submodule init` writes it, so that a setup command with no
 * `--init` still checks out one that a turn did. None names a program. A remote's `uploadpack` and `vcs` do, and
 * `extensions.worktreeConfig` has git read a second file.
 */
const KEPT_SETTINGS =
  /^(?:core\.(?:repositoryformatversion|worktree)|extensions\.(?!(?:worktreeconfig|submodulepathconfig)$)[^.]+|remote\..+\.(?:url|pushurl|fetch|tagopt|promisor|partialclonefilter)|branch\..+\.(?:remote|merge)|submodule\..+\.url)$/s;

/** What `git config --null --list` gives of a new repository that says how the old one is stored, which it need not. */
const STORAGE = /^(?:core\.repositoryformatversion|extensions\..+)$/s;

/** What a renewed repository has from a new one, a person's own template included. */
const FROM_NEW = ["hooks", "info", "description"];

/**
 * What a round deletes of a repository besides links and empty directories: a new one has it from git, git writes it
 * again, or it is a setting. A directory of these goes only when it holds no directory: git puts files only in them.
 */
const MADE_AGAIN = new Set([
  ...FROM_NEW,
  ...["index", "config.worktree", "FETCH_HEAD", "ORIG_HEAD", "COMMIT_EDITMSG"],
  // What a driver killed while it wrote them left (`replace`).
  ...["config.pharn-loop", "HEAD.pharn-loop"],
]);

/** What the names of the directories start with that hold what a round moved out of git's way (renewRepositories). */
const LEFT = "pharn-loop-left-";

type Settings = [key: string, value: string][];

/**
 * What a renewed repository sets that a clone does not: git reads each commit and each object as it is, whatever a ref
 * under `refs/replace/` or the commit-graph file says, which stay with the refs and the objects.
 */
const AS_RECORDED: Readonly<Settings> = [
  ["core.usereplacerefs", "false"],
  ["core.commitgraph", "false"],
];

/** `settings` as the text of a configuration file, each value quoted. */
export function configText(settings: Readonly<Settings>): string {
  const escaped = (text: string): string => text.replace(/[\\"]/g, "\\$&");
  return settings
    .map(([key, value]) => {
      const first = key.indexOf(".");
      const last = key.lastIndexOf(".");
      const name = first === last ? "" : ` "${escaped(key.slice(first + 1, last))}"`;
      const text = escaped(value).replaceAll("\n", "\\n").replaceAll("\t", "\\t").replaceAll("\b", "\\b");
      return `[${key.slice(0, first)}${name}]\n\t${key.slice(last + 1)} = "${text}"\n`;
    })
    .join("");
}

const isRealFile = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;

const isRealDirectory = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

/** The directories that hold the run's own submodule repositories. */
export interface Holders {
  /** Each a `modules/`, in which git keeps the repository of a submodule by its name. Never a repository itself. */
  modules: readonly string[];
  /** Each a repository, the `.git` directory of a submodule in the work tree, which has a `modules/` of its own. */
  repositories: readonly string[];
}

/** What git takes for the content of a HEAD (`validate_headref`), a ref or an id, in the bytes of it that git reads. */
const HEAD_TEXT = /^(?:ref:[ \t\n\r]*refs\/|[0-9a-fA-F]{40})/;
const HEAD_BYTES = 255;

const holdsDirectory = (dir: string): boolean =>
  readdirSync(dir, { withFileTypes: true }).some((entry) => entry.isDirectory());

/**
 * True when git keeps packs in `dir`: a directory itself, with no directory in it. A submodule can be named
 * `assets/objects/pack`: its git directory, or one below it, holds directories. Git puts one there only for an incremental
 * multi-pack-index: without a HEAD such a repository is moved aside, not mended.
 */
const holdsPacks = (dir: string): boolean => isRealDirectory(dir) && !holdsDirectory(dir);

/**
 * True when `dir` is a repository, or was one until a turn changed it: it has an `objects/` that git can enter, with a HEAD
 * beside it or the `pack/` git makes in it. One without a HEAD can still hold the only copy of a commit, so `renew` mends it.
 * As the file system finds the names, which is how git does: `renew` gives each the letter case git writes (nameAsGit).
 * What `renew` leaves of one is a repository to git, so git puts no other submodule's inside it
 * (`validate_submodule_git_dir`).
 */
function isRepository(dir: string): boolean {
  const objects = join(dir, "objects");
  if (statSync(objects, { throwIfNoEntry: false })?.isDirectory() !== true) return false;
  try {
    accessSync(objects, constants.X_OK);
  } catch {
    return false;
  }
  const head = lstatSync(join(dir, "HEAD"), { throwIfNoEntry: false });
  return (head !== undefined && !head.isDirectory()) || holdsPacks(join(objects, "pack"));
}

/**
 * Gives each entry of the repository `dir` that git reads under a name of KEPT, or as its `config`, that very name. A file
 * system that takes `REFS` for `refs` gives git the refs of the one a turn renamed, and `renew` goes by the name.
 */
function nameAsGit(dir: string): void {
  const names = readdirSync(dir);
  const folded = (name: string): string => name.toLowerCase().toUpperCase();
  for (const name of [...KEPT, "config"]) {
    if (names.includes(name) || lstatSync(join(dir, name), { throwIfNoEntry: false }) === undefined) continue;
    const listed = names.find((other) => folded(other) === folded(name));
    if (listed !== undefined) renameSync(join(dir, listed), join(dir, name));
  }
}

/**
 * The content git reads of the HEAD at `path`: of a file its own, and of a symbolic link to a ref, which git writes with
 * `core.preferSymlinkRefs`, the same as a file. Null for none, and for one git does not take, with which its directory would be no repository.
 */
function headText(path: string): string | null {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (stats?.isSymbolicLink()) {
    const to = readlinkSync(path);
    return to.startsWith("refs/") ? `ref: ${to}\n` : null;
  }
  const text = stats?.isFile() ? readFileSync(path, "latin1") : "";
  return HEAD_TEXT.test(text.slice(0, HEAD_BYTES)) ? text : null;
}

/** Removes what is at `path`: of a symbolic link the link, never what it names. */
const remove = (path: string): void => rmSync(path, { recursive: true, force: true });

/**
 * `below`, a relative path, in the directory `dir`, when each directory on the way and what is there are directories
 * themselves; null when nothing is there, or one of them is a file or a symbolic link, which could lead elsewhere, or
 * when `below` has a `..`.
 */
export function directoryIn(dir: string, below: string): string | null {
  let at = dir;
  for (const name of below.split("/")) {
    if (name === "..") return null;
    at = join(at, name);
    if (!isRealDirectory(at)) return null;
  }
  return at;
}

/** The names of the way from the directory `from` to `to`, both real paths; null when `to` is not in it. */
function wayTo(from: string, to: string): string[] | null {
  const inside = relative(from, to);
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return null;
  return inside === "" ? [] : inside.split(sep);
}

/**
 * True when a round makes the repository `repository` again (renewRepositories): it is in one of `holders`, where git keeps
 * a submodule's, every symbolic link of its path followed. One in another place there, such as below `objects/` of
 * another repository, which stays as it is, is not. The system resolves the paths (`native`): git gives a path as the
 * disk has its name, whatever its case was given as.
 */
export function isRenewed(holders: Holders, repository: string): boolean {
  const real = realpathSync.native(repository);
  const isNamedIn = (modules: string, way: readonly string[]): boolean => {
    let at = modules;
    for (const [index, name] of way.entries()) {
      at = join(at, name);
      if (!isRepository(at)) continue;
      const rest = way.slice(index + 1);
      return rest.length === 0 || (rest[0] === "modules" && isNamedIn(join(at, "modules"), rest.slice(1)));
    }
    return false;
  };
  const inOne = (dir: string, isOne: boolean): boolean => {
    const from = realpathSync.native(dir);
    const way = wayTo(from, real);
    if (way === null) return false;
    if (!isOne) return isNamedIn(from, way);
    if (!isRepository(from)) return false;
    return way.length === 0 || (way[0] === "modules" && isNamedIn(join(from, "modules"), way.slice(1)));
  };
  return holders.modules.some((dir) => inOne(dir, false)) || holders.repositories.some((dir) => inOne(dir, true));
}

/**
 * Makes each repository of `holders`, and each one's own under its `modules/`, as git clones one: its hooks, its `info/`
 * and the settings of a new repository, with KEPT and KEPT_SETTINGS of its own. It has no index then. A symbolic link goes,
 * never what it names. Of the rest only MADE_AGAIN is deleted. Anything else, such as a directory that is no repository or
 * one git does not put there, can be the only copy of something: it is moved out of git's way, to a directory
 * `pharn-loop-left-*` beside the `modules/` it was in, or in the `.git` directory it was in, and goes with the run's
 * worktree. The caller has checked that each holder is the run's
 * (directoryIn): everything in it is written or removed, and nothing out of it. `run` runs git in a directory and gives
 * its output as Latin-1; the new repository is made in one in `scratchIn`.
 */
export function renewRepositories(
  holders: Holders,
  scratchIn: string,
  run: (cwd: string, args: readonly string[]) => string,
): void {
  if (holders.modules.length + holders.repositories.length === 0) return;
  const scratch = mkdtempSync(join(scratchIn, "pharn-loop-new-"));
  try {
    const list = (file: string): Settings =>
      configRecords(run(scratch, ["config", "--file", file, "--no-includes", "--null", "--show-scope", "--list"])).map(
        ({ key, value }): [string, string] => [key, value],
      );
    run(scratch, ["init", "--quiet"]);
    const made = join(scratch, ".git");
    const own = list(join(made, "config")).filter(([key]) => !STORAGE.test(key) && key !== "core.worktree");
    // On the file system of what is moved there: the caller refuses another one mounted in a holder.
    let leftIn = "";
    let left: string | undefined;
    const isLeft = (path: string): boolean => path.startsWith(join(leftIn, LEFT)) && isRealDirectory(path);
    const setAside = (path: string): void => {
      left ??= mkdtempSync(join(leftIn, LEFT));
      const to = join(left, relative(leftIn, path));
      mkdirSync(dirname(to), { recursive: true });
      try {
        renameSync(path, to);
      } catch (error) {
        // A git still at work there removes its own files, such as a lock.
        if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) throw error;
      }
    };
    /** Takes what is at `path` out of git's way. Deleted: a link, an empty directory, and, with `madeAgain`, git's files. */
    const clear = (path: string, madeAgain = false): void => {
      const stats = lstatSync(path, { throwIfNoEntry: false });
      if (stats === undefined) return;
      if (stats.isDirectory() && readdirSync(path).length === 0) rmdirSync(path);
      else if (stats.isSymbolicLink() || (madeAgain && !(stats.isDirectory() && holdsDirectory(path)))) remove(path);
      else setAside(path);
    };
    // Beside the old one, which the new one replaces at once: a driver killed here leaves one or the other. In a file of
    // its own: a link a turn put at that name goes first.
    const replace = (path: string, content: string): void => {
      const text = `${path}.pharn-loop`;
      clear(text, true);
      writeFileSync(text, content, { encoding: "latin1", flag: "wx" });
      renameSync(text, path);
    };
    const renew = (dir: string): void => {
      nameAsGit(dir);
      const config = join(dir, "config");
      const kept = isRealFile(config) ? list(config).filter(([key]) => KEPT_SETTINGS.test(key)) : [];
      // Where the file system takes `CONFIG` for `config`, the new one would get that name, and go below.
      if (!readdirSync(dir).includes("config") || isRealDirectory(config)) clear(config);
      replace(config, configText([...own, ...kept, ...AS_RECORDED]));
      const head = join(dir, "HEAD");
      const text = headText(head);
      const listed = readdirSync(dir).includes("HEAD");
      if (!listed || !isRealFile(head) || text === null) {
        if (!listed || isRealDirectory(head)) clear(head);
        replace(head, text ?? readFileSync(join(made, "HEAD"), "latin1"));
      }
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "config") continue;
        // `objects` may be a link: git reads each object by its id (CORE-1383).
        if (KEPT.has(entry.name) && (!entry.isSymbolicLink() || entry.name === "objects")) continue;
        const at = join(dir, entry.name);
        if (!isLeft(at)) clear(at, MADE_AGAIN.has(entry.name));
      }
      // Without it git would take `dir` for no repository, and another submodule's could be in it.
      if (!isRealDirectory(join(dir, "refs"))) {
        clear(join(dir, "refs"));
        mkdirSync(join(dir, "refs"));
      }
      for (const name of FROM_NEW) {
        if (existsSync(join(made, name)))
          cpSync(join(made, name), join(dir, name), { recursive: true, verbatimSymlinks: true });
      }
      if (isRealDirectory(join(dir, "modules"))) renewNamed(join(dir, "modules"));
    };
    const directoriesIn = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        if (!entry.isDirectory()) return [];
        // U+FFFD: Node read a byte of the name that is not UTF-8, so the path names another directory, if any.
        if (entry.name.includes("\ufffd"))
          throw new Error(`cannot read ${JSON.stringify(dir)}: the name of a directory in it is not UTF-8`);
        return [join(dir, entry.name)];
      });
    const holdsRepository = (dir: string): boolean =>
      directoriesIn(dir).some((at) => isRepository(at) || holdsRepository(at));
    /** Each repository in `dir`, a `modules/` or a directory in one: a submodule's name can have a `/`. */
    const renewNamed = (dir: string): void => {
      for (const at of directoriesIn(dir)) {
        if (isLeft(at)) continue;
        if (isRepository(at)) renew(at);
        else if (holdsRepository(at)) renewNamed(at);
        // A directory at a submodule's name is a repository git cannot read: with none there, it clones one.
        else clear(at);
      }
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) clear(join(dir, entry.name));
      }
    };
    for (const dir of holders.modules) {
      [leftIn, left] = [dirname(dir), undefined];
      renewNamed(dir);
    }
    for (const dir of holders.repositories) {
      [leftIn, left] = [dir, undefined];
      if (isRepository(dir)) renew(dir);
      else renewNamed(dir);
    }
  } finally {
    remove(scratch);
  }
}
