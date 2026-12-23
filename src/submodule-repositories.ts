import {
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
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

/** True when git takes `dir` for a repository of its own: one with no `commondir`, whose HEAD is a file. */
const isRepository = (dir: string): boolean =>
  isRealFile(join(dir, "HEAD")) && statSync(join(dir, "objects"), { throwIfNoEntry: false })?.isDirectory() === true;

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

/**
 * True when the repository `repository` is one of `holders`, directories, or in one, every symbolic link of its path
 * followed. The system resolves both (`native`): git gives a path as the disk has its name, whatever its case was given as.
 */
export function isHeldBy(holders: readonly string[], repository: string): boolean {
  const real = realpathSync.native(repository);
  return holders.some((holder) => {
    const inside = relative(realpathSync.native(holder), real);
    return inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
  });
}

/**
 * Makes each repository in `roots`, directories that hold repositories or are one, and each one's own under `modules/`,
 * as git clones one: its hooks, its `info/` and the settings of a new repository, with KEPT and KEPT_SETTINGS of its own.
 * It has no index then. What is no repository there goes, and so does a symbolic link, never what it names. The caller
 * has checked that each of `roots` is the run's (directoryIn): everything in it is written or removed, and nothing out of
 * it. `run` runs git in a directory and gives its output as Latin-1; the new repository is made in one in `scratchIn`.
 */
export function renewRepositories(
  roots: readonly string[],
  scratchIn: string,
  run: (cwd: string, args: readonly string[]) => string,
): void {
  if (roots.length === 0) return;
  const scratch = mkdtempSync(join(scratchIn, "pharn-loop-new-"));
  try {
    const list = (file: string): Settings =>
      configRecords(run(scratch, ["config", "--file", file, "--no-includes", "--null", "--show-scope", "--list"])).map(
        ({ key, value }): [string, string] => [key, value],
      );
    run(scratch, ["init", "--quiet"]);
    const made = join(scratch, ".git");
    const own = list(join(made, "config")).filter(([key]) => !STORAGE.test(key) && key !== "core.worktree");
    const renew = (dir: string): void => {
      const config = join(dir, "config");
      const kept = isRealFile(config) ? list(config).filter(([key]) => KEPT_SETTINGS.test(key)) : [];
      // Beside the old one, which the new one replaces at once: a driver killed here leaves one or the other. In a file of
      // its own: a link a turn put at that name goes first.
      const text = join(dir, "config.pharn-loop");
      remove(text);
      writeFileSync(text, configText([...own, ...kept, ...AS_RECORDED]), { encoding: "latin1", flag: "wx" });
      renameSync(text, config);
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "config") continue;
        // `objects` may be a link: git reads each object by its id (CORE-1383).
        if (KEPT.has(entry.name) && (!entry.isSymbolicLink() || entry.name === "objects")) continue;
        remove(join(dir, entry.name));
      }
      for (const name of FROM_NEW) {
        if (existsSync(join(made, name)))
          cpSync(join(made, name), join(dir, name), { recursive: true, verbatimSymlinks: true });
      }
    };
    const walk = (dir: string): void => {
      if (isRepository(dir)) {
        renew(dir);
        if (isRealDirectory(join(dir, "modules"))) walk(join(dir, "modules"));
        return;
      }
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) walk(join(dir, entry.name));
        else remove(join(dir, entry.name));
      }
    };
    for (const dir of roots) walk(dir);
  } finally {
    remove(scratch);
  }
}
