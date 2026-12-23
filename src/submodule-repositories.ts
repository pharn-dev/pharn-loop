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
import { isAbsolute, join, relative, sep } from "node:path";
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
  /^(?:core\.(?:repositoryformatversion|worktree)|extensions\.(?!(?:worktreeconfig|submodulepathconfig)$)[^.]+|remote\..+\.(?:url|fetch|tagopt|promisor|partialclonefilter)|branch\..+\.(?:remote|merge)|submodule\..+\.url)$/s;

/** What `git config --null --list` gives of a new repository that says how the old one is stored, which it need not. */
const STORAGE = /^(?:core\.repositoryformatversion|extensions\..+)$/s;

/** What a renewed repository has from a new one, a person's own template included. */
const FROM_NEW = ["hooks", "info", "description"];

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

/**
 * True when `dir` is a repository, or was one until a turn changed it: it has an `objects/` that git can enter, with a HEAD
 * beside it or the `pack/` git makes in it. One without a HEAD can still hold the only copy of a commit, so `renew` mends it.
 * By the names the directory lists: where the file system takes `OBJECTS` for `objects`, git does too, and `renew` would
 * remove it. What `renew` leaves of one is a repository to git, so git puts no other submodule's inside it
 * (`validate_submodule_git_dir`).
 */
function isRepository(dir: string): boolean {
  const names = readdirSync(dir);
  if (!names.includes("objects")) return false;
  const objects = join(dir, "objects");
  if (statSync(objects, { throwIfNoEntry: false })?.isDirectory() !== true) return false;
  try {
    accessSync(objects, constants.X_OK);
  } catch {
    return false;
  }
  return (names.includes("HEAD") && !isRealDirectory(join(dir, "HEAD"))) || isRealDirectory(join(objects, "pack"));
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
 * and the settings of a new repository, with KEPT and KEPT_SETTINGS of its own. It has no index then. What is no repository
 * there goes, and so does a symbolic link, never what it names. The caller has checked that each holder is the run's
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
    // Beside the old one, which the new one replaces at once: a driver killed here leaves one or the other. In a file of
    // its own: a link a turn put at that name goes first.
    const replace = (path: string, content: string): void => {
      const text = `${path}.pharn-loop`;
      remove(text);
      writeFileSync(text, content, { encoding: "latin1", flag: "wx" });
      renameSync(text, path);
    };
    const renew = (dir: string): void => {
      const config = join(dir, "config");
      const kept = isRealFile(config) ? list(config).filter(([key]) => KEPT_SETTINGS.test(key)) : [];
      // Where the file system takes `CONFIG` for `config`, the new one would get that name, and go below.
      if (!readdirSync(dir).includes("config") || isRealDirectory(config)) remove(config);
      replace(config, configText([...own, ...kept, ...AS_RECORDED]));
      const head = join(dir, "HEAD");
      const text = headText(head);
      const listed = readdirSync(dir).includes("HEAD");
      if (!listed || !isRealFile(head) || text === null) {
        if (!listed || isRealDirectory(head)) remove(head);
        replace(head, text ?? readFileSync(join(made, "HEAD"), "latin1"));
      }
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "config") continue;
        // `objects` may be a link: git reads each object by its id (CORE-1383).
        if (KEPT.has(entry.name) && (!entry.isSymbolicLink() || entry.name === "objects")) continue;
        remove(join(dir, entry.name));
      }
      // Without it git would take `dir` for no repository, and another submodule's could be in it.
      if (!isRealDirectory(join(dir, "refs"))) {
        remove(join(dir, "refs"));
        mkdirSync(join(dir, "refs"));
      }
      for (const name of FROM_NEW) {
        if (existsSync(join(made, name)))
          cpSync(join(made, name), join(dir, name), { recursive: true, verbatimSymlinks: true });
      }
      if (isRealDirectory(join(dir, "modules"))) renewNamed(join(dir, "modules"));
    };
    /** Each repository in `dir`, a `modules/` or a directory in one: a submodule's name can have a `/`. */
    const renewNamed = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const at = join(dir, entry.name);
        if (!entry.isDirectory()) {
          remove(at);
          continue;
        }
        // U+FFFD: Node read a byte of the name that is not UTF-8, so `at` names another directory, if any.
        if (entry.name.includes("\ufffd"))
          throw new Error(`cannot read ${dir}: the name of a directory in it is not UTF-8`);
        if (isRepository(at)) renew(at);
        else {
          renewNamed(at);
          // An empty directory at a submodule's name is a repository git cannot read: with none there, it clones one.
          if (readdirSync(at).length === 0) rmdirSync(at);
        }
      }
    };
    for (const dir of holders.modules) renewNamed(dir);
    for (const dir of holders.repositories) {
      if (isRepository(dir)) renew(dir);
      else renewNamed(dir);
    }
  } finally {
    remove(scratch);
  }
}
