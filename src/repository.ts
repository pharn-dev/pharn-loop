import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { guardOf, type RepositoryPlaces } from "./worktree-path.js";

// Where the repository of a directory is, found from its files alone: no git is started (CORE-1366). `resume`, `answer`,
// `clean` and `status` run the git that a run's state names, and the state is in the repository. A git of the PATH asked
// where that is would run first, as the user: one an agent turn put in an earlier directory of the PATH, such as the
// checkout's node_modules/.bin, could name itself in the state then, and judge the run. `host` and `init` start no git at
// all for the same reason, and `run` finds here which directories no git may come from (`placesOf`, CORE-1536).
//
// It finds what git finds (gitrepository-layout, and GIT_DIR in git's manual), with two differences, since it reads no
// configuration: `core.worktree` does not move the root, and a bare repository that GIT_DIR or a `.git` file names is not
// refused. Nor does it stop at the edge of a file system, or ask who owns the repository (`safe.directory`): the run's git
// asks that. `init` writes at the root and has no git to ask, so it refuses a bare repository and stops at that edge, as
// git does (`writableRoot`).
// An entry it cannot read, but for a ceiling and a worktree record, is an error, where git can pass over it.
// A wrong answer, or one that a file a turn wrote leads to, goes no further than here: a run's seal is kept under a name
// made from the git common directory (src/run-seal.ts), so a state found in another one is refused. That name is made from
// the path as it is spelled, so a path a file names keeps its spelling here, as in git (`realPathOf`): where the file
// system takes two spellings for one, such as `Main` and `main` on macOS, `run` asked git and kept that one.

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

/** The most bytes a configuration file is read of. */
const MAX_CONFIG_BYTES = 1024 * 1024;

/**
 * The parts of a configuration file, as git parses one: blanks, a comment, a section's header, and a variable with its
 * value or none. A value ends with its line, unless a backslash ends that, and at a comment outside its quotes.
 */
const CONFIG_PART =
  /[ \t\r\n]+|[#;][^\n]*|\[(?<section>[A-Za-z0-9.-]+)(?<sub>[ \t\r]+"(?:[^"\\\n]|\\[^\n])*")?\]|(?<name>[A-Za-z][A-Za-z0-9-]*)[ \t]*(?:=(?<value>(?:"(?:[^"\\\n]|\\["\\\ntbn])*"|\\["\\\ntbn]|[^"\\\n#;])*)(?:[#;][^\n]*)?)?(?=\n|$)/y;

/** What a letter after a backslash stands for in a value of the configuration; any other character is itself. */
const CONFIG_ESCAPES: Readonly<Record<string, string>> = { t: "\t", b: "\b", n: "\n" };

/** A whole number as git reads one: decimal, octal after a `0` or hexadecimal, and a unit. */
const GIT_INTEGER =
  /^[ \t\n\v\f\r]*[+-]?(?:0x(?<hex>[0-9a-f]+)|(?<octal>0[0-7]*)|(?<decimal>[1-9]\d*))(?<unit>[kmg]?)$/i;

/** The largest number git reads for a boolean. */
const MAX_GIT_INTEGER = 2 ** 31 - 1;

/** The most symbolic links one path is followed through, as Linux follows: a path that leads back to itself has no end. */
const MAX_LINKS = 40;

/**
 * The repository `cwd` is in, in the environment `env`: the one GIT_DIR names, or the first a `.git` leads to from `cwd`
 * up, below any directory GIT_CEILING_DIRECTORIES names. Throws, saying why, when there is none, when `cwd` is in a git
 * directory rather than a work tree, when a `.git` file names no git directory, and when a file cannot be read.
 */
export function findRepository(cwd: string, env: NodeJS.ProcessEnv): Repository {
  const { root, commonDir } = located(cwd, env);
  return { root, commonDir };
}

/**
 * The root of the repository `cwd` is in, as `findRepository` finds it, for `init` to write at. Throws where git has no
 * work tree there, so nothing is written that cannot be committed: past the edge of a file system, unless
 * GIT_DISCOVERY_ACROSS_FILESYSTEM has git go on, and at a repository that its configuration calls bare.
 */
export function writableRoot(cwd: string, env: NodeJS.ProcessEnv): string {
  const { root, commonDir, gitDir, dotGitIn } = located(cwd, env);
  if (env.GIT_WORK_TREE) return root;
  const goesOn = gitBoolean(env.GIT_DISCOVERY_ACROSS_FILESYSTEM ?? "", "GIT_DISCOVERY_ACROSS_FILESYSTEM");
  if (dotGitIn !== null && !goesOn && statSync(dotGitIn).dev !== statSync(cwd).dev) {
    throw new Error(`not inside a git work tree: ${dotGitIn}, which holds .git, is on another file system`);
  }
  // A linked worktree's own git directory is another one than the repository's, which may be bare.
  if (gitDir === commonDir && isBare(commonDir)) {
    throw new Error(`not inside a git work tree: ${commonDir} is a bare repository`);
  }
  return root;
}

/**
 * True when git takes the repository at `commonDir` for a bare one: the last `core.bare` of its own configuration is true.
 * git follows no include for it and reads no other file or variable, but for `config.worktree` once
 * `extensions.worktreeConfig` is on, as `git sparse-checkout` turns it, and takes neither from a configuration that names
 * no format version. Throws for a file, or a value, that git refuses.
 */
function isBare(commonDir: string): boolean {
  const own = configOf(join(commonDir, "config"));
  if (!own.some(({ key }) => key === "core.repositoryformatversion")) return false;
  const all = isOn("extensions.worktreeconfig", own) ? [...own, ...configOf(join(commonDir, "config.worktree"))] : own;
  return isOn("core.bare", all);
}

/** One line of a configuration file: `section.name`, in lower case, and its value, null when it has none. */
interface Setting {
  key: string;
  value: string | null;
}

/** True when the last value of `key` in `settings` is true. Each one is read, as git does, which refuses any that is no boolean. */
function isOn(key: string, settings: readonly Setting[]): boolean {
  const values = settings.filter((setting) => setting.key === key).map(({ value }) => gitBoolean(value, key));
  return values.at(-1) ?? false;
}

/** The settings of the configuration file at `path`, in order, with no include followed; none when it is not there. */
function configOf(path: string): Setting[] {
  const text = (textOf(path, MAX_CONFIG_BYTES) ?? "").replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  const settings: Setting[] = [];
  let section = "";
  for (let at = 0; at < text.length; at = CONFIG_PART.lastIndex) {
    CONFIG_PART.lastIndex = at;
    const part = CONFIG_PART.exec(text)?.groups;
    if (part === undefined) {
      const line = text.slice(0, at).split("\n").length;
      throw new Error(`not inside a git work tree: git cannot read line ${line} of ${path}`);
    }
    if (part.section !== undefined) section = `${part.section}.${part.sub ?? ""}`.toLowerCase();
    if (part.name === undefined) continue;
    settings.push({
      key: `${section}${part.name.toLowerCase()}`,
      value: part.value === undefined ? null : unquoted(part.value),
    });
  }
  return settings;
}

/** `value` as git takes it from a configuration: its lines joined, blanks around it and the quotes left out, escapes read. */
function unquoted(value: string): string {
  return value
    .replace(/\\(.)/gs, (kept, next) => (next === "\n" ? "" : kept))
    .replace(/^[ \t\r]+|[ \t\r]+$/g, "")
    .replace(/\\(.)|"/gs, (_, next?: string) => (next === undefined ? "" : (CONFIG_ESCAPES[next] ?? next)));
}

/** `value`, that of `name`, as git reads a boolean: a name with no value is true, and an empty one false. Throws for any other text. */
function gitBoolean(value: string | null, name: string): boolean {
  if (value === null || /^(?:true|yes|on)$/i.test(value)) return true;
  if (/^(?:false|no|off)?$/i.test(value)) return false;
  const { hex, octal, decimal, unit = "" } = GIT_INTEGER.exec(value)?.groups ?? {};
  const digits = hex ?? octal ?? decimal ?? "";
  const number = Number.parseInt(digits, hex === undefined ? (octal === undefined ? 10 : 8) : 16);
  const size = number * 1024 ** ["", "k", "m", "g"].indexOf(unit.toLowerCase());
  if (size <= MAX_GIT_INTEGER) return size !== 0;
  throw new Error(`not inside a git work tree: git reads no boolean in ${JSON.stringify(value)}, the value of ${name}`);
}

/**
 * Why the files of the repository `cwd` is in do not say which one it is, or null when they are as git writes them
 * (CORE-1608). A turn can write in the git directory, where Claude Code's sandbox refuses it `config` and `hooks` alone, and
 * a file `commondir` there has git take its hooks and settings from another place, or from the same one by another name:
 * what is kept outside the repository under a name made from that path is then not found.
 *
 * git writes that file in the git directory of a linked worktree only: a directory in `worktrees` of the repository's own,
 * neither of them a link, and it leads to the repository's own, which the worktree's `.git` file, no part of the git
 * directory, spells too. git-annex puts a link in that file's place. That one and the directory `cwd` is in are all that is
 * trusted here.
 */
export function misledProblem(cwd: string, env: NodeJS.ProcessEnv): string | null {
  // git opens no `commondir` then, and no turn sets a variable of this process.
  if (env.GIT_COMMON_DIR) return null;
  const { gitDir, named, commonDir } = located(cwd, env);
  const records = dirname(named);
  const owner = dirname(records);
  const left = "an agent turn of an earlier run can have left it so";
  // git names the one of a linked worktree by the worktree's directory, and never `.git`: that is a checkout in a directory
  // named `worktrees`.
  const isLinked = basename(records) === "worktrees" && basename(named) !== ".git";
  if (isLinked && ["HEAD", "objects", "refs"].some((name) => isThere(join(owner, name)))) {
    const linkless = [records, named].every((dir) => lstatSync(dir).isDirectory());
    if (linkless && commonDir === realPathOf(owner)) return null;
    return (
      `${named} is not as git makes the git directory of a linked worktree, and git takes its hooks and settings from ` +
      `another place: ${left}. Its file commondir must hold ../.. alone, and neither it nor ${records} may be a symbolic ` +
      "link. Put that right, or start from another checkout, and try again"
    );
  }
  const file = join(gitDir, "commondir");
  if (!isThere(file)) return null;
  return (
    `${file} is there, and git takes its hooks and settings from where it leads: git writes none in this place, and ` +
    `${left}. Remove it and try again`
  );
}

/**
 * `findRepository`'s answer, with the git directory it found, the path that named it, which can go through links, and the
 * directory whose `.git` led there, null with GIT_DIR.
 */
function located(
  cwd: string,
  env: NodeJS.ProcessEnv,
): Repository & { gitDir: string; named: string; dotGitIn: string | null } {
  const here = realpathSync.native(cwd);
  const workTree = env.GIT_WORK_TREE;
  const named = workTree === undefined || workTree === "" ? null : realPathOf(joined(here, workTree));
  if (env.GIT_DIR !== undefined) {
    const isNamed = env.GIT_DIR !== "" && statOf(joined(here, env.GIT_DIR)) !== null;
    const gitDir = isNamed ? followed(pathFrom(here, env.GIT_DIR)) : null;
    const commonDir = gitDir === null ? null : commonDirOf(gitDir, here, env);
    if (gitDir === null || commonDir === null) {
      throw new Error(`cannot find the repository: GIT_DIR names no git directory: ${JSON.stringify(env.GIT_DIR)}`);
    }
    return { root: named ?? here, commonDir, gitDir, named: namedAt(pathFrom(here, env.GIT_DIR)), dotGitIn: null };
  }
  const ceilings = (env.GIT_CEILING_DIRECTORIES ?? "").split(delimiter).filter(isAbsolute).flatMap(ceilingAt);
  for (let dir = here; ; dir = dirname(dir)) {
    const at = join(dir, ".git");
    const gitDir = followed(at);
    const commonDir = gitDir === null ? null : commonDirOf(gitDir, here, env);
    if (gitDir !== null && commonDir !== null) {
      return { root: named ?? dir, commonDir, gitDir, named: namedAt(at), dotGitIn: dir };
    }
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

/** The main checkout Git can identify from the common directory alone. */
export function mainCheckout(commonDir: string): string | null {
  return basename(commonDir) === ".git" ? dirname(commonDir) : null;
}

/**
 * The directories of `repository`: its work tree, its git common directory, and its worktrees as `git worktree list`
 * names them, read from the files git reads them from, with no git started. The main worktree, the first, is the directory
 * that holds a common directory named `.git`, whether or not the configuration calls that one bare. git does not record
 * where the main worktree of any other common directory is: it is named as a bare repository then, which is no work tree.
 * A record that cannot be read is left out, as git leaves it out: a person's worktree can be in a directory this user
 * cannot read, and an agent turn can write a record.
 */
export function placesOf({ root, commonDir }: Repository): RepositoryPlaces {
  const checkout = mainCheckout(commonDir);
  const main = { path: checkout ?? commonDir, bare: checkout === null };
  const records = join(commonDir, "worktrees");
  const linked = orElse<string[]>([], () => readdirSync(records)).flatMap((id) => {
    const record = join(records, id);
    const dotGit = orElse(null, () => textOf(join(record, "gitdir")))?.replace(/[\r\n]+$/, "");
    // No path holds a NUL. One that cannot be followed, such as one to a directory this user cannot read, is named as it
    // is spelled: a worktree whose own .git leads back to itself still holds programs.
    if (!dotGit || dotGit.includes("\0")) return [];
    return [{ path: dirname(orElse(resolve(record, dotGit), () => pathFrom(record, dotGit))), bare: false }];
  });
  return { checkout: root, gitDir: commonDir, worktrees: [main, ...linked] };
}

/**
 * The directories from `cwd` up that hold a `.git`, whatever it is: a turn that writes a git directory in a subdirectory,
 * or changes where a worktree's own one leads, has `cwd` in another repository, and the checkout is still one of these
 * (CORE-1536). So is a superproject's. Not one that `home`, the account's, is in, nor `/`: a repository of a person's
 * settings there would have every program of that home, or of the system, in it.
 */
export function checkoutsAbove(cwd: string, home: string | null): string[] {
  const found: string[] = [];
  for (let dir = realpathSync.native(cwd); dirname(dir) !== dir; dir = dirname(dir)) {
    const holdsHome = home !== null && guardOf(home, { checkout: dir, gitDir: dir, worktrees: [] }) !== null;
    if (!holdsHome && orElse(null, () => lstatSync(join(dir, ".git"))) !== null) found.push(dir);
  }
  return found;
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
export function followed(at: string): string | null {
  if (!(statOf(at)?.isFile() ?? false)) return at;
  const path = namedIn(at);
  return path === null ? null : realPlaceAt(dirname(at), path);
}

/** What the `.git` file at `at` names, as it is written there, or null when it names none. */
function namedIn(at: string): string | null {
  return /^gitdir: (.+?)[\r\n]*$/s.exec(textOf(at) ?? "")?.[1] ?? null;
}

/**
 * The path of the git directory `at` leads to, no link on it followed: what a file there names, or a link when it is a
 * checkout's `.git`, or `at` itself. Any other link can be in the git directory, where a turn can put one: GIT_DIR can name
 * the git directory of a linked worktree.
 */
function namedAt(at: string): string {
  let path: string | null = null;
  if (statOf(at)?.isFile() ?? false) path = namedIn(at);
  else if (basename(at) === ".git" && lstatSync(at).isSymbolicLink()) path = readlinkSync(at);
  return path === null ? at : joined(dirname(at), path);
}

/**
 * The git common directory of the git directory `gitDir`: GIT_COMMON_DIR, relative to `cwd`, or what its `commondir` file
 * names, relative to `gitDir`, or else itself. Null when `gitDir` is no git directory: it holds no `HEAD` git reads, or
 * its common directory lacks `refs`, or `objects` where GIT_OBJECT_DIRECTORY names no other directory for them.
 */
function commonDirOf(gitDir: string, cwd: string, env: NodeJS.ProcessEnv): string | null {
  if (!isHead(join(gitDir, "HEAD"))) return null;
  let shared: string | null = gitDir;
  if (env.GIT_COMMON_DIR) {
    shared = realPlaceAt(cwd, env.GIT_COMMON_DIR);
  } else {
    const file = textOf(join(gitDir, "commondir"))?.replace(/[\r\n]+$/, "");
    if (file) shared = realPlaceAt(gitDir, file);
  }
  if (shared === null) return null;
  const objects = env.GIT_OBJECT_DIRECTORY ? joined(cwd, env.GIT_OBJECT_DIRECTORY) : join(shared, "objects");
  return isDirectory(objects) && isDirectory(join(shared, "refs")) ? shared : null;
}

/**
 * The directory that a file `commondir` in the git directory `gitDir` names, its symbolic links resolved, or null when no
 * such file is there, or nothing where it leads. Throws for one that is no regular file, or longer than any path: git may
 * follow it all the same, so it must not count as none.
 */
export function commonDirNamed(gitDir: string): string | null {
  const at = join(gitDir, "commondir");
  if (statOf(at) === null) return null;
  const path = textOf(at)?.replace(/[\r\n]+$/, "");
  if (path === undefined) throw new Error(`cannot tell which directory ${at} names`);
  return path === "" ? null : realPlaceAt(gitDir, path);
}

/**
 * The absolute path of `path`, relative to `base`, spelled as `resolve` spells it. `resolve` drops a `..` with the name
 * before it, though, which names another place when that name is a symbolic link: the path is then the one the system
 * opens, its links resolved. Only for a path something is at: any other is spelled as `resolve` spells it.
 */
export function pathFrom(base: string, path: string): string {
  const spelled = resolve(base, path);
  const opened = joined(base, path);
  const there = statOf(opened);
  if (there === null) return spelled;
  const named = statOf(spelled);
  return named?.ino === there.ino && named.dev === there.dev ? spelled : realPathOf(opened);
}

/** `path`, relative to `base`, with its symbolic links resolved, or null when nothing is there. */
function realPlaceAt(base: string, path: string): string | null {
  const opened = joined(base, path);
  return statOf(opened) === null ? null : realPathOf(opened);
}

/** `path` from `base`, with every `..` left in, for the system to follow. */
function joined(base: string, path: string): string {
  return isAbsolute(path) ? path : `${base}/${path}`;
}

/**
 * The absolute `path` with its symbolic links resolved, each other name as it is spelled, as git does it: a `..` leaves
 * the directory that the links before it lead to. `realpathSync` drops it as text, and its `native` form gives the
 * spelling on the disk.
 */
function realPathOf(path: string): string {
  let at = "/";
  let links = 0;
  const names = path.split("/").reverse();
  for (let name = names.pop(); name !== undefined; name = names.pop()) {
    const next = join(at, name);
    if (name === "" || name === "." || name === ".." || !lstatSync(next).isSymbolicLink()) {
      at = next;
      continue;
    }
    links += 1;
    if (links > MAX_LINKS) throw new Error(`cannot follow ${path}: more than ${MAX_LINKS} symbolic links`);
    const target = readlinkSync(next);
    if (isAbsolute(target)) at = "/";
    names.push(...target.split("/").reverse());
  }
  return at;
}

/**
 * The text of the regular file at `path`, or null when none is there, or one of more than `largest` bytes. Opened
 * without blocking: a process a turn left running can put a FIFO in the git directory, which must not hold the command.
 */
function textOf(path: string, largest: number = MAX_POINTER_BYTES): string | null {
  const fd = absentAsNull(() => openSync(path, constants.O_RDONLY | constants.O_NONBLOCK));
  if (fd === null) return null;
  try {
    const stat = fstatSync(fd);
    return stat.isFile() && stat.size <= largest ? readFileSync(fd, "utf8") : null;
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

/** True when something is at `path`, a link that leads nowhere too. */
function isThere(path: string): boolean {
  return absentAsNull(() => lstatSync(path)) !== null;
}

/** What `read` returns, or `otherwise` when it throws. */
function orElse<T>(otherwise: T, read: () => T): T {
  try {
    return read();
  } catch {
    return otherwise;
  }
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
