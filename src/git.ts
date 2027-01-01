import { isUtf8 } from "node:buffer";
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { createHash, type Hash, randomBytes } from "node:crypto";
import {
  accessSync,
  appendFileSync,
  closeSync,
  constants,
  copyFileSync,
  type Dirent,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmSync,
  type Stats,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  cleaningFilters,
  cleanPrograms,
  configRecords,
  filterKey,
  filtersLeftOff,
  GIT_CRYPT_HEADER,
  gitCryptKey,
  isGitCrypt,
  knownFilters,
  lfsConfig,
  lfsExtensions,
  lfsSettings,
  NO_CONVERSIONS,
  NO_LFS_DOWNLOAD,
  namedFilters,
  outerFilters,
  outerNames,
  ownValue,
  PROGRAM_SETTINGS,
  setupSettings,
  smudges,
  transportSettings,
} from "./conversions.js";
import { type IndexEntry, type NamedOtherwise, renamesOnDisk } from "./disk-names.js";
import { CHECK_TIMEOUT_MS } from "./driver/gate-timeout.js";
import type { LeftRunning, SetupFiles, SquashRequest } from "./driver/ports.js";
import { isRunId } from "./driver/run-id.js";
import { DIR_MODE } from "./driver/run-store.js";
import type { Conversions, ConvertedFile } from "./driver/state.js";
import { createTail } from "./driver/tail.js";
import { isNewer } from "./init/semver.js";
import { besideOthers, closeMark, endLeftOf, killLeft, type Mark, newMark } from "./left-running.js";
import { foldedPath, unicodePath } from "./letter-case.js";
import { holdSignals, runProcess, type SignalHold } from "./process.js";
import { pathFrom } from "./repository.js";
import { directoryIn, type Holders, isRenewed, renewRepositories } from "./submodule-repositories.js";
import { escapeControlCharacters, shown, shownInAscii } from "./text.js";
import { emptyWorkTree, mountPointIn, openDirectories, withReadOnlyOpened } from "./work-tree-files.js";
import { guardOf, type RepositoryPlaces } from "./worktree-path.js";

// The git facts the command line and the driver read, and the few writes a run makes: its worktree and branch, a
// commit per agent turn, the squash and what `clean` removes. Every call passes git an argument list, never a shell
// string. Nothing here pushes, and only a git that may fetch (createGit), which `run` has until the worktree is made,
// talks to a remote: in a partial clone it fetches what the clone lacks. Any other fetches nothing (NO_FETCH). A listing of the index, of a tree or of a checkout's status grows
// with the repository: git writes it to a file, read a record at a time. Any other output is read whole, up to
// GIT_BUFFER. Every git call goes through spawnGit, or through runGit where a turn's commit may start a filter, reads a ref or moves one, and
// none runs a hook of the repository or of its configuration. A path git gives is read as bytes: the driver gives those
// bytes back to git and to the file system, and turns them into text only for a caller (pathText), which turns the text
// back into the bytes (pathBytes).

/**
 * What every git call here runs with: no hook of the hooks directory runs, no commit is signed (publishing decides that,
 * PL2.2), no background maintenance starts in the user's repository, the index is one file, and no fsmonitor command
 * runs, the one `core.fsmonitor` names in the repository or in one an agent turn left inside the work tree, which git asks
 * about while it stages or reads the status. git's documentation gives `/dev/null` as the hooks path that turns them all off.
 * A hook the configuration names (`hook.<name>.command`, git 2.54 and later) is not in that directory: `hooksOff` turns
 * it off by its name. `-c` reaches the git that a call starts in an embedded repository too.
 */
const DRIVER_CONFIG = [
  "-c",
  `core.hooksPath=${devNull}`,
  "-c",
  "commit.gpgSign=false",
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
  // Empty, not `false`: before git 2.36 the value is a command path, so `false` would run a command named false. The
  // empty value turns it off on every version.
  "-c",
  "core.fsmonitor=",
  // `true` makes `git add` fail on a file whose line ends git would write otherwise at a checkout, and the run's own
  // checkouts write them as a clone does, whatever `core.autocrlf` says (CLONE_LINE_ENDS).
  "-c",
  "core.safecrlf=false",
  // `true` marks each file git writes to the index unchanged, and git then stages none of them again, whatever is on disk:
  // a commit would hold a file whose filter failed as it is (CORE-1546).
  "-c",
  "core.ignoreStat=false",
  // git keeps a split index in two files. With `index.skipHash`, which `feature.manyFiles` turns on, it does not find the
  // second one again: the index lists none of the files, and a commit deletes them (CORE-1618).
  "-c",
  "core.splitIndex=false",
];
/**
 * How long, in milliseconds, the gits that move a run's branch wait for a lock: a turn could set a wait with no end.
 * git's own waits are 100 ms, and 1 s for the packed refs.
 */
const SHORT_LOCK_WAITS: [key: string, value: string][] = [
  ["core.filesRefLockTimeout", "1000"],
  ["core.packedRefsTimeout", "1000"],
  ["reftable.lockTimeout", "1000"],
];
/** How long the gits that put a run's branch back may take, together, when the commit's limit has passed, or almost has. */
const PUT_BACK_MS = 30_000;
/**
 * How long each git may take that looks what else moved with a run's branch at the squash: what a whole reading of the refs
 * gets just before it (gate/refs.ts). A listing of 300,000 packed refs took half a second (CORE-1668).
 */
const SQUASH_LOOK_TIMEOUT_MS = 2 * 60_000;

/**
 * What a checkout of the driver runs with: it writes every file of the commit into the work tree, whatever sparse
 * checkout the repository, the worktree's own configuration or a turn sets. A file the commit holds and a sparse
 * checkout left off the disk could be written by a test, loaded and removed again, and the tree and the stats would be
 * as they were before the command (CORE-1342).
 */
const WHOLE_CHECKOUT = ["-c", "core.sparseCheckout=false"];

/**
 * What the two checkouts of a run's own worktree, at entry and at each round, and a round's checkout of a submodule the
 * run moved run with besides: line ends as a clone with no `core.autocrlf` or `core.eol` of its own writes them, so a file is as the commit and its `.gitattributes` say,
 * whatever the repository's, the user's or the system's configuration or a turn sets (CORE-1369).
 */
const CLONE_LINE_ENDS = ["-c", "core.autocrlf=false", "-c", "core.eol=native"];

/**
 * How long the checkout of a new worktree may take: in a partial clone git fetches the files a sparse checkout left out
 * from the remote, and a fetch that does not end would hold `run` forever. The driver's default limit of a step it has
 * not measured.
 */
export const WORKTREE_CHECKOUT_TIMEOUT_MS = 30 * 60_000;

/**
 * How long the reads of a base's files before that checkout may take together, in one repository (`filesOf`), and one
 * read of a file (`showFile`): in a partial clone they fetch from the same remote, so the limit is the checkout's.
 */
export const BASE_READ_TIMEOUT_MS = WORKTREE_CHECKOUT_TIMEOUT_MS;

/**
 * How long the driver's commit of a turn may take, all its gits and the filters they run together: the same default, since
 * no step measures it. A filter can run twice on a file there (CORE-1546).
 */
export const COMMIT_TIMEOUT_MS = WORKTREE_CHECKOUT_TIMEOUT_MS;

/**
 * What that checkout and those reads run with: git and Git Credential Manager ask for no password in the terminal, so a
 * remote that needs one the credential helper does not give fails at once rather than waiting for an answer nobody gives.
 */
const NO_PROMPT = { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };

/**
 * The variables that point git at a repository, its objects, a work tree or an index: those of `git rev-parse
 * --local-env-vars` that name a place. Set to the developer's checkout, they would make a command run in a run's
 * worktree act on the checkout instead, so nothing that runs there inherits them.
 */
export const LOCATION_VARIABLES = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_PREFIX",
] as const;

/**
 * The variables that change how git reads a pathspec. No git that judges a run inherits them (judgeEnv): a path or
 * pathspec it is given means what it says, whatever the environment sets.
 */
const PATHSPEC_VARIABLES = [
  "GIT_LITERAL_PATHSPECS",
  "GIT_GLOB_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
] as const;

/**
 * What a call that names a path of a commit runs with: on macOS git composes the characters of its arguments, and a file
 * the commit stores under a decomposed (NFD) name, as one committed on Linux can be, would count as absent or unchanged.
 */
const AS_STORED = ["-c", "core.precomposeunicode=false"];

/** The pathspec of every path of the repository, wherever git runs in it. */
const ALL_PATHS = ":(top)";

/** The byte of `/`. */
const SLASH = 0x2f;

/** `env` without the LOCATION_VARIABLES, for git and every command that runs in a run's worktree. */
export function worktreeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const name of LOCATION_VARIABLES) delete out[name];
  return out;
}

/**
 * What makes git read each object and each commit's parents as they are recorded. An agent turn can write to the git
 * directory its worktree shares with the repository: a ref under `refs/replace/` makes git show another object in an
 * object's place, and `info/grafts` gives a commit other parents, so the gate would judge a change no commit holds
 * (CORE-1275). Any value of GIT_NO_REPLACE_OBJECTS turns the refs off, from git 2.42 whatever `core.useReplaceRefs` says.
 * It leaves the grafts file on, which GIT_GRAFT_FILE names: no file can be under devNull, and git says nothing of one
 * that is not there. `shallow`, which only takes parents away, is read as it is: a shallow clone does not hold those
 * parents. A gate command can write it to cut the base off HEAD's history, so the check holds HEAD to descend from
 * the commit it compares with (CORE-1343).
 */
const AS_RECORDED = { GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: join(devNull, "no-grafts") } as const;

/**
 * The same, as settings. Git 2.36 to 2.41 reads `core.useReplaceRefs` after GIT_NO_REPLACE_OBJECTS, so a turn that sets
 * it in the repository turns the refs on again there. The commit-graph file holds a copy of each commit's parents, which
 * git reads in the commit's place without comparing the two.
 */
const AS_RECORDED_SETTINGS = [
  ["core.useReplaceRefs", "false"],
  ["core.commitGraph", "false"],
] as const;

/** What a PATH becomes when no entry of it is kept: no file is under devNull. An empty one is the working directory. */
const NO_DIRECTORY = join(devNull, "no-path");

/** Prints the object directory of the repository git runs in, as an absolute path. */
const FIND_OBJECTS = ["rev-parse", "--path-format=absolute", "--git-path", "objects"];

/** What a git that judges a run takes from a PATH: the entries kept, and the git in them, null when none holds one. */
interface Lookup {
  path: string;
  git: string | null;
  /** The words that say the first git in the repository is passed over (passOverRepository), or null when none is. */
  passedOver: string | null;
  /** The repository the lookup was made in, whose programs findOnPath passes over, or null when made without one. */
  places: RepositoryPlaces | null;
}

/** A directory that npx, npm run and pnpm run put on the PATH: the programs of the packages a project installs. */
const LOCAL_BIN = /\/node_modules\/\.bin$/;

/**
 * Each entry of the PATH that leads to one in the repository, or in a directory above the checkout, as passOverRepository
 * found it before anything started, with its path from the checkout, or null when it is not under it (CORE-1599).
 */
const localBins = new Map<string, string | null>();

/** Each GIT_EXEC_PATH that is in the repository, as passOverRepository found it: no git that judges a run gets it. */
const execPathsInside = new Set<string>();

/** The lookup of each PATH this process has judged with. */
const lookups = new Map<string, Lookup>();

/**
 * The git a run's state names, which every call of this process with no PATH runs while useRecordedGit has set it; null
 * when none is set, and git is then the one in the system's own directories.
 */
let noPathGit: string | null = null;

/**
 * The lookup of `path`. A relative entry is looked up from the directory a process runs in, and so is an empty one,
 * which stands for that directory: for a call in the run's worktree, both name a directory an agent turn can write
 * (CORE-1282). `pnpm exec` puts one first. Those, and the entries in a run's worktree, are left out. The git is found
 * once in this process for each PATH, by the version check before a run's first step, so a git that an agent turn or a
 * gate command puts in a directory of the PATH is not the one that runs. `resume`, `answer`, `clean` and `status` are
 * new processes: they find the repository without git (findRepository), and put the git the run's state names in place
 * of the one found before they start any (useRecordedGit), with no PATH too. With `places`, the lookup is made again
 * without the entries whose git is in the repository there, and without its `localBins`, whatever they hold: pharn-guard
 * starts a `python3` by its name too. It is kept for the later calls (passOverRepository).
 */
function lookupOf(path: string, places?: RepositoryPlaces): Lookup {
  const known = places === undefined ? lookups.get(path) : undefined;
  if (known !== undefined) return known;
  let passedOver: string | null = null;
  const kept = path.split(delimiter).filter((entry) => {
    if (!isOutsideRuns(entry)) return false;
    const git = `${entry}/git`;
    const inside = places === undefined || !isProgram(git) ? null : placeOnWay(git, places);
    if (inside === null) return !localBins.has(entry);
    passedOver ??=
      `the git at ${JSON.stringify(git)} on the PATH is passed over: it is reached through ${inside.label} ` +
      `${inside.dir}, where an agent turn can write. A run's git and pharn-guard then find no other program in that ` +
      "directory of the PATH either, such as a filter's or python3";
    return false;
  });
  // Not `join`, which drops a `..` and the name before it: the system follows that name first when it is a link.
  const git = kept.map((entry) => `${entry}/git`).find((file) => isProgram(file) && isOutsideRuns(file)) ?? null;
  const lookup = {
    path: kept.length === 0 ? NO_DIRECTORY : kept.join(delimiter),
    git,
    passedOver,
    places: places ?? null,
  };
  lookups.set(path, lookup);
  lookups.set(lookup.path, lookup);
  return lookup;
}

/**
 * Has this process pass over each git of the PATH of `env` that is in the repository at `places`, or that is reached
 * through a symbolic link there, with the entry that leads to it: an agent turn can write it (CORE-1536). Called before
 * anything starts a git, it starts none. Returns what says so of the first one, or null when there is none. A
 * GIT_EXEC_PATH that leads there is not passed on either (judgeEnv): the git that judges stays the same, so nothing says so.
 * Nor does anything say that a `node_modules/.bin` there with no git in it, or one of a directory above the checkout, is
 * left out: under npx there always is one.
 */
export function passOverRepository(env: NodeJS.ProcessEnv, places: RepositoryPlaces): string | null {
  const execPath = env.GIT_EXEC_PATH;
  if (execPath !== undefined && placeOnWay(`${execPath}/git`, places) !== null) execPathsInside.add(execPath);
  // One that is not there yet counts too: npx names the one of each directory above, and a turn can make it.
  for (const entry of env.PATH?.split(delimiter).filter(isAbsolute) ?? []) {
    // By its name, or by where it leads: a link at node_modules itself is not followed for the project's place.
    const bin = [resolve(entry), realOf(entry)].find((path) => LOCAL_BIN.test(path));
    if (bin === undefined) continue;
    const way = relative(realOf(places.checkout), realOf(dirname(dirname(bin)))).split(sep);
    if (!way.every((name) => name === "..") && placeOnWay(entry, places) === null) continue;
    localBins.set(entry, way[0] === ".." ? null : join(...way, "node_modules/.bin"));
  }
  return env.PATH === undefined ? null : lookupOf(env.PATH, places).passedOver;
}

/**
 * What says that `git`, the git a run's state names, is in the repository at `places`, or reached through a symbolic link
 * there, where an agent turn can write; null when it is not, or names none. `run` records no such git (CORE-1536) where it
 * is started: `above` names the checkout above this directory when nothing else is in the way, so a command started
 * outside that one can still run this git. Null when the repository itself holds it.
 */
export function recordedGitInRepository(
  git: string | null,
  places: RepositoryPlaces,
): { why: string; above: string | null } | null {
  const inside = git === null ? null : placeOnWay(git, places);
  if (git === null || inside === null) return null;
  return {
    why:
      `the git its state names, ${JSON.stringify(git)}, is reached through ${inside.label} ${inside.dir}, ` +
      "where an agent turn can write",
    above: placeOnWay(git, { ...places, above: [] }) === null ? inside.dir : null,
  };
}

/** The directory of `places` that `program`, or a symbolic link on the way to it, is in, or null when none is. */
export function placeOnWay(program: string, places: RepositoryPlaces): ReturnType<typeof guardOf> {
  for (const dir of directoriesOnWay(program) ?? []) {
    const inside = guardOf(dir, places);
    if (inside !== null) return inside;
  }
  return null;
}

/**
 * True when `path` is absolute and, its symbolic links resolved, not in a run's worktree: the directory a run id names.
 */
function isOutsideRuns(path: string): boolean {
  return isAbsolute(path) && !realOf(path).split(sep).some(isRunId);
}

/**
 * The absolute `path` with its symbolic links resolved, in the letter case the disk has, or as placeOf gives it when nothing
 * is there. The system resolves it (`native`): Node's own realpath drops a `..` and the name before it, a link or not.
 */
function realOf(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return placeOf(path);
  }
}

/** True when `path` is a file this user may execute, or a symbolic link to one. */
function isProgram(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * The git that judges a run in `env`, by its absolute path, as found when this process first judged with that PATH.
 * By its name when there is none, so that starting it fails. When `env` has no PATH, the git a run's state names, put
 * in place by useRecordedGit, or else by its name: the system's own directories.
 */
export function gitProgram(env: NodeJS.ProcessEnv): string {
  if (env.PATH === undefined) return noPathGit ?? "git";
  return lookupOf(env.PATH).git ?? "git";
}

/**
 * The git that judges a run in `env`, by the absolute path it was found at on the PATH, for the run's state to keep; null
 * when `env` has no PATH. Not where a link there leads: a package manager moves that on each update.
 */
export function judgingGit(env: NodeJS.ProcessEnv): string | null {
  return env.PATH === undefined ? null : lookupOf(env.PATH).git;
}

/**
 * The program `name` on the PATH of `env`, by its absolute path, as the judging git is found: the first entry outside
 * every run's worktree that holds a program of that name this user can run, itself outside them and, once
 * passOverRepository has looked at that PATH, not in the repository nor reached through a symbolic link there, nor in a
 * node_modules/.bin above the checkout (CORE-1599). `program` is null when there is none, or no PATH; `passedOver` says why
 * the first of those is not taken, and is null when there is none.
 */
export function findOnPath(
  name: string,
  env: NodeJS.ProcessEnv,
): { program: string | null; passedOver: string | null } {
  let passedOver: string | null = null;
  if (env.PATH === undefined) return { program: null, passedOver };
  const places = lookups.get(env.PATH)?.places ?? null;
  for (const entry of env.PATH.split(delimiter)) {
    const file = `${entry}/${name}`;
    if (!isOutsideRuns(entry) || !isProgram(file) || !isOutsideRuns(file)) continue;
    const inside = places === null ? null : placeOnWay(file, places);
    if (inside === null && !localBins.has(entry)) return { program: file, passedOver };
    const through = inside === null ? "a directory above this checkout" : `${inside.label} ${inside.dir}`;
    passedOver ??= `${JSON.stringify(file)}, is reached through ${through}, where an agent turn can write`;
  }
  return { program: null, passedOver };
}

/** The program findOnPath finds, or null. */
export function programOnPath(name: string, env: NodeJS.ProcessEnv): string | null {
  return findOnPath(name, env).program;
}

/** True when `path` is absolute, a program this user can run, and outside every run's worktree. */
export function isRunnableOutsideRuns(path: string): boolean {
  return isAbsolute(path) && isProgram(path) && isOutsideRuns(path);
}

/**
 * Why `git`, the git a run's state names, cannot judge it in `env` any more, or null when it can: it is still a program
 * this user can run, outside every run's worktree. Its version is not read here. Null names no git, which is right only
 * when `env` has no PATH either.
 */
export function recordedGitProblem(git: string | null, env: NodeJS.ProcessEnv): string | null {
  if (git === null) return env.PATH === undefined ? null : "it started with no PATH, and its state names no git";
  if (!isAbsolute(git) || !isProgram(git)) {
    return `the git it started with, ${JSON.stringify(git)}, is no longer a program this user can run`;
  }
  if (!isOutsideRuns(git)) return `the git it started with, ${JSON.stringify(git)}, is in a run's worktree`;
  return null;
}

/**
 * Has every later call of this process with the PATH of `env` run `git`, the git a run's state names, in place of the
 * one found there (CORE-1356): the driver's calls, the check's and pharn-guard's. The entries of the PATH that are kept
 * stay as they are. When `env` has no PATH, every call of this process with none runs `git` in place of the system's
 * own. Returns what puts the earlier lookup back; the caller calls it once it is done. Does nothing when `git` is null.
 */
export function useRecordedGit(env: NodeJS.ProcessEnv, git: string | null): () => void {
  if (git === null) return () => {};
  if (env.PATH === undefined) {
    const was = noPathGit;
    noPathGit = git;
    return () => {
      noPathGit = was;
    };
  }
  const found = lookupOf(env.PATH);
  const keys = [env.PATH, found.path];
  const before = keys.map((key) => lookups.get(key));
  const pinned = { ...found, git };
  for (const key of keys) lookups.set(key, pinned);
  return () => {
    for (const [index, key] of keys.entries()) {
      const was = before[index];
      if (was === undefined) lookups.delete(key);
      else lookups.set(key, was);
    }
  };
}

/**
 * `env` for every git that judges a run: the driver's own calls, the check's and pharn-guard's. Objects and parents are
 * read as recorded, a pathspec as it is written, and a diff with the context its options ask for. No program is looked
 * up in the run's worktree: not git (gitProgram), nor one that git or pharn-guard starts. The driver's own calls still
 * read the repository's attributes and configuration, but a round's checkout and every tree id run no filter but those a run
 * recorded (filtersOff): pharn-guard and the check's own git calls read neither (src/gate/git-dir.ts). The setup and
 * gate commands get what stepEnv makes of `env`, and the agent what agentEnv does.
 */
export function judgeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = withSettings({ ...env, ...AS_RECORDED }, AS_RECORDED_SETTINGS);
  if (out.PATH !== undefined) out.PATH = lookupOf(out.PATH).path;
  // git starts its own programs from this directory, a git among them: the rule of a PATH entry holds for it too.
  const execPath = out.GIT_EXEC_PATH ?? "";
  if (!isOutsideRuns(execPath) || execPathsInside.has(execPath)) delete out.GIT_EXEC_PATH;
  for (const name of PATHSPEC_VARIABLES) delete out[name];
  // It sets a diff's context and wins over `--unified`: no option turns it off (CORE-1273).
  delete out.GIT_DIFF_OPTS;
  return out;
}

/**
 * `env` for the setup and gate commands of a run in its worktree `cwd`. Each `node_modules/.bin` of the repository, or of
 * a directory above it, on the PATH goes to its end, and the worktree's own takes the checkout's place: an agent turn can
 * write a `node` or a `git` in the checkout's, which npx puts first (CORE-1599). A tool that only the checkout has is
 * still found.
 */
export function stepEnv(env: NodeJS.ProcessEnv, cwd: string): NodeJS.ProcessEnv {
  const entries = env.PATH?.split(delimiter) ?? [];
  const last = entries.filter((entry) => localBins.has(entry));
  if (last.length === 0) return env;
  const first = entries.flatMap((entry) => {
    const at = localBins.get(entry);
    return at === undefined ? [entry] : at === null ? [] : [join(cwd, at)];
  });
  return { ...env, PATH: [...first, ...last].join(delimiter) };
}

/**
 * `env` for the agent, and for the read of its version, so that both find one program: no entry of the PATH that leads
 * into a run's worktree, a relative or an empty one included, and each of `localBins` last. A turn can write its worktree
 * from inside the agent's own sandbox, and what it left there would run as the next turn, outside it (CORE-1599).
 */
export function agentEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env.PATH === undefined) return env;
  const kept = env.PATH.split(delimiter).filter(isOutsideRuns);
  const last = kept.filter((entry) => localBins.has(entry));
  const PATH = [...kept.filter((entry) => !localBins.has(entry)), ...last].join(delimiter);
  return { ...env, PATH: PATH === "" ? NO_DIRECTORY : PATH };
}

/**
 * `env` for the one read that is to give what a person's git gives (src/gate/shown.ts): as judgeEnv, but with the
 * commit-graph, whatever the configuration says: a setting a turn wrote can turn it off, and on again once the run's branch
 * is checked out (`includeIf.onbranch`). Without replace refs, which are looked up by their names, and the grafts file: git
 * reads no commit-graph where there is one of either.
 */
export function shownEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return withSettings(judgeEnv(env), [["core.commitGraph", "true"]]);
}

/** `env` for a git that is to follow replace refs as a person's does, whatever the configuration says: as judgeEnv, but for them. */
export function replacingEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { GIT_NO_REPLACE_OBJECTS: _, ...out } = withSettings(judgeEnv(env), [["core.useReplaceRefs", "true"]]);
  return out;
}

/**
 * The error of a read of a base's files (`filesOf`), of HEAD (`head`) or of what a git reads here (`readAsJudge`) that was
 * ended at its time limit: it says nothing of them.
 */
export class ReadTimeLimitError extends Error {}

/** The error of a read of files whose content the repository lacks, by a git that fetches nothing (`filesOf`). */
export class LackedObjectError extends Error {}

/** The error of `onlyCopies` when a git it ran failed, and not what pharn-loop read itself: which git ran says more. */
export class GitFailedError extends Error {}

/** The error of an object the repository holds under an id that its content does not have, or of a checkout that read one. */
export class NotItsIdError extends Error {}

/** The error of a base git cannot read though its commit is there: an object is lost or damaged, or its fetch failed. */
export class UnreadableObjectError extends Error {}

/** The files of a commit or a tree, read many at a time (`filesOf`). */
export interface TreeFiles {
  /**
   * The paths of the files, symbolic links included and submodules not, relative to the repository root. One that is not
   * UTF-8 is left out: git cannot be asked for it by a text.
   */
  paths: ReadonlySet<string>;
  /**
   * The text of each file of `paths` that is there, by its path, or undefined for one of more than `largest` bytes, by
   * default the most a git call may print. Such a one is hashed all the same. In a partial clone, the contents of all of
   * them the clone lacks are fetched together, in one fetch, by a git that may fetch (createGit). Throws with git's error
   * when a content cannot be read or fetched, when one is not what its id names, and when the time limit is reached.
   */
  texts: (paths: Iterable<string>, largest?: number) => Map<string, string | undefined>;
}

export interface Git {
  /** The top of the work tree that contains `cwd`. Throws when `cwd` is not inside a work tree. */
  toplevel: (cwd: string) => string;
  /** The absolute path of the repository's common git directory. In a linked worktree it is the main `.git`. */
  commonDir: (cwd: string) => string;
  /**
   * The worktrees `git worktree list` names for the repository at `root`, the main one first: each one's path as git
   * records it, and whether it is a bare repository rather than a work tree. A worktree whose directory is gone is
   * listed all the same.
   */
  worktrees: (root: string) => { path: string; bare: boolean }[];
  /** True when the repository has at least one commit. */
  hasCommit: (cwd: string) => boolean;
  /** True when the repository git finds at `cwd` holds an object under the id `commit`, whatever it is. Fetches nothing. */
  holdsCommit: (cwd: string, commit: string) => boolean;
  /**
   * The commit HEAD points to. Throws when git cannot read it, and a ReadTimeLimitError when git has not said after
   * `limitMs`, HEAD_TIMEOUT_MS by default.
   */
  head: (cwd: string, limitMs?: number) => string;
  /** The full name of the branch a commit in the work tree at `cwd` would move, or null when HEAD names none. */
  headRef: (cwd: string) => string | null;
  /**
   * The id of the tree of `commit` in the repository at `cwd`, read as git finds it there: git hashes a commit whose tree
   * it is asked for, and not the trees and files below it. Throws when git cannot read it.
   */
  treeId: (cwd: string, commit: string) => string;
  /** True when `git status` lists nothing, untracked files included whatever the user's configuration says. */
  isClean: (cwd: string) => boolean;
  /**
   * The id of the tree the work tree holds now: tracked changes, files marked assume-unchanged or skip-worktree, and
   * untracked files that are not ignored included, and each checked-out submodule at the commit its HEAD points to,
   * whatever its `ignore` says. With checked-out submodules, a hash of their own work trees follows it after a "+", and
   * so does one of the files in the directory of a submodule that is not checked out, which git does not list. Two
   * work trees with the same files have the same id. The index of the work tree is not changed;
   * ignored files are not read. No filter runs but those of `conversions`, as recorded (filtersOff): a file another would
   * convert is read as it is. Without `conversions`, so is one that git-crypt or Git LFS converts, and it is written to
   * the repository's objects as it is on disk. In a checked-out submodule, and in `cwd` when `submodule` says it is one,
   * only those run that git's other configuration defines there too (outerFilters). A checked-out submodule whose path is
   * not UTF-8 throws: git cannot be started in it.
   */
  tree: (cwd: string, conversions?: Conversions, submodule?: boolean) => string;
  /**
   * The id `tree` would give for `cwd` if `paths`, each relative to it, were absent. The files stay. An ignored file,
   * or one that is not there, leaves the id unchanged. A checked-out submodule whose path is not UTF-8 throws: git cannot
   * be started in it.
   */
  treeWithout: (cwd: string, paths: readonly string[], conversions?: Conversions) => string;
  /**
   * The text of the file at `path`, relative to the root, in `commit`, which may be any commit or tree id, or null when
   * it has no file there. Throws when git cannot read `commit` itself, or the file, such as one a partial clone lacks
   * and cannot fetch, or may not (createGit): a read that fails is never taken for a file that is absent. Asks for no
   * password, and is killed at BASE_READ_TIMEOUT_MS. The trees are read from `objects`, an object directory, when it is
   * given, and the content always from the repository: it throws when that content is not the one its id names.
   */
  showFile: (cwd: string, commit: string, path: string, objects?: string) => string | null;
  /**
   * The files `treeish`, a commit or tree id, holds, listed once, to read many of them in few git calls (TreeFiles).
   * Every call asks for no password, and git is killed once they have taken `limitMs` together, BASE_READ_TIMEOUT_MS by
   * default: a ReadTimeLimitError. Throws when git cannot read `treeish`. The files are listed from `objects`, an object
   * directory, when it is given, and their contents always read from the repository (TreeFiles).
   */
  filesOf: (cwd: string, treeish: string, limitMs?: number, objects?: string) => TreeFiles;
  /**
   * The paths, relative to the repository root, that differ between `from` and `to`, commits or trees, and match one of
   * `pathspecs`: added, removed or changed. A rename is both its paths, so a file moved into or out of a pathspec is
   * listed. `from` null is the empty tree: every matching path of `to` is added. None when `pathspecs` is empty.
   * Throws when git cannot compare the two commits. Each path as pathText gives it; give it to the file system through
   * pathBytes. Only trees are read, from `objects`, an object directory, when it is given.
   */
  changedPaths: (
    cwd: string,
    from: string | null,
    to: string,
    pathspecs: readonly string[],
    objects?: string,
  ) => string[];
  /**
   * The paths, relative to the repository root, of the files in the work tree at `cwd` that git ignores and that match
   * one of `pathspecs`. A directory git ignores as a whole is not listed, nor are the files in it, so `node_modules/`
   * is never read. Nor are the files in a directory with no tracked file that a pathspec matches itself, as `:(top)` and
   * `*` do: give one that only files match. None when `pathspecs` is empty. Each path as pathText gives it; give it to the
   * file system through pathBytes.
   */
  ignoredPaths: (cwd: string, pathspecs: readonly string[]) => string[];
  /**
   * The submodules `treeish`, a commit or tree id, records: each one's path relative to the repository root and the
   * commit it points to. Throws when git cannot read `treeish`. Each path as pathText gives it; give it to the file
   * system through pathBytes. Only trees are read, from `objects`, an object directory, when it is given.
   */
  gitlinks: (cwd: string, treeish: string, objects?: string) => { path: string; commit: string }[];
  /**
   * Copies into `objects`, an object directory of the driver's own, the trees of `roots`, commits and trees, from the
   * repository of the submodule checked out at `cwd`, under the ids git computes from their content (CORE-1383): `gitlinks`,
   * `changedPaths` and `showFile` read them there. One the repository does not hold is passed over. Throws when an
   * object's content is not its id's, naming it. Does nothing without `objects`.
   */
  holdTrees: (cwd: string, objects: string | undefined, roots: readonly string[]) => void;
  /**
   * The directories `treeish`, a commit or tree id, holds at any depth, a submodule counted as one, each by its path as
   * pathText gives it: what the gate's sandbox pins, the root and the directories above it aside. Throws when git cannot
   * read `treeish`. Only trees are read, from `objects`, an object directory, when it is given.
   */
  directories: (cwd: string, treeish: string, objects?: string) => string[];
  /**
   * The submodules `treeish`, a commit or tree id, records at any depth whose directory in the work tree at `cwd` holds
   * other files than the commit recorded for it: each by its path relative to `cwd`, with the recorded commit, a space,
   * and the id of what it holds, so the same files held against another recorded commit get another id. A checked-out
   * submodule (one whose directory holds a `.git`) is named when the tree its work tree holds, as `tree` reads it, is not
   * the recorded commit's, or its repository lacks that commit: an edit or an untracked file not committed inside it,
   * or a commit inside it that `treeish` does not record. The id of what it holds is the one `tree` gives for it, but for
   * the files in the directories of its own submodules that are not checked out. Its
   * own submodules are read the same way, against the commits its work tree records, whether or not it holds the
   * recorded commit's files. A checked-out one that its work tree records at another commit than its recorded commit
   * does is named too: with its own id when its files name it, otherwise with the id of the submodule that holds it. A
   * submodule that is not checked out is named when its path holds any file or symbolic link, at any depth: git sees none
   * of them, so no commit holds them. The id of what it holds is `files:` and a hash of their paths, permission bits and
   * contents. An absent or empty directory is not named. Each path as pathText gives it. Each is read as `tree` reads a
   * submodule with `conversions`. Throws when git cannot read `treeish` or a checked-out submodule, also one whose path is
   * not UTF-8. `treeish` is read from `objects`, an object directory of the driver's own, when it is given, and so are a
   * submodule's own objects, copied there first as `holdTrees` does; without it both are read as git finds them.
   */
  unrecordedSubmodules: (
    cwd: string,
    treeish: string,
    conversions?: Conversions,
    objects?: string,
  ) => Record<string, string>;
  /**
   * The checked-out submodules `treeish`, a commit or tree id, records at any depth that hold a file otherwise than the
   * commit recorded for them does, by the bytes on disk: a smudge filter, an attribute or a setting in the submodule's
   * own git directory, which a turn can write, converts a file at its checkout, and git shows none of it (CORE-1368).
   * Each by its path relative to `cwd`, with an id of the recorded commit and of what its files hold instead. The files
   * are those of the commit its HEAD points to, whose contents are there also in a partial clone: a submodule whose HEAD
   * holds another tree than the recorded commit, or none, is named too. A file git writes the same way from the commit
   * and its own `.gitattributes` alone counts as the commit's, and so does one these keep in Git LFS that holds the
   * content its pointer names. A file that is not there, one that is not tracked and what a submodule that is not
   * checked out holds are not read. Named too, by those paths and what is there: one whose index names a file that is
   * there and the commit does not hold, or lacks one that the commit holds and is not there (CORE-1383). Its own
   * submodules are read against the commits its HEAD records. Reads every file of each, and fetches nothing. Throws when git cannot read
   * `treeish` or a checked-out submodule, also one whose path is not UTF-8. `treeish` and the submodules' own objects are
   * read from `objects` as `unrecordedSubmodules` reads them.
   */
  alteredSubmodules: (cwd: string, treeish: string, objects?: string) => Record<string, string>;
  /**
   * The submodules `treeish`, a commit or tree id, records at any depth that are not checked out in the work tree at
   * `cwd`, whether their directory holds files or none, or is absent: each by its path relative to `cwd`, with the commit
   * recorded for it, which nothing that runs in the work tree runs on. One is checked out when its directory holds a
   * `.git` whose repository has that directory as its work tree and sets no sparse checkout (`core.sparseCheckout`, as
   * git reads it there). For one that sets a sparse checkout, a space and a hash of the paths of the files of the
   * recorded commit that are not on disk follow the commit, so that one which leaves out other files, or is not checked
   * out at all, gets another id (CORE-1376). One counts too, with a space and `elsewhere` last, when its git directory is
   * neither under `modules/` in that of `cwd` nor its own `.git` directory or below one of a submodule that holds it: no
   * round makes that one again as git clones it (CORE-1375). The submodules of a checked-out one, sparse or not, are read
   * against the commit recorded for it, or against its HEAD when its repository lacks that commit. `before` is an earlier answer for
   * the same work tree, if there is one: it could name none inside a submodule that was not checked out then, which it
   * has with the commit alone. Inside one that is now, one is left out while the commit `before` has for the outer one
   * records it at the same commit, and named when that commit is not there to read.
   * With `leftOut`, one whose index marks a file skip-worktree that its work tree does not hold (`leftOut`) gets such an
   * id too, and so does one `before` has with a hash while any file is not there, whatever its repository sets now. One
   * with a hash is then named inside any submodule. Read so after the test turn and after a setup command, which may
   * check a submodule out again as configuration or a hook in its repository says (CORE-1342). Each path as pathText gives
   * it. Throws when git cannot read `treeish`, and on a checked-out submodule whose path is not UTF-8. `treeish` is
   * read from `objects` as `unrecordedSubmodules` reads it.
   */
  notCheckedOut: (
    cwd: string,
    treeish: string,
    before: Readonly<Record<string, string>>,
    leftOut?: boolean,
    objects?: string,
  ) => Record<string, string>;
  /**
   * The files the index of the work tree at `cwd` marks skip-worktree that the work tree does not hold: what `commitAll`
   * keeps as indexed, and no gate command runs on. A test could write such a file, load it and remove it, and the tree
   * and the stats would be as before the command (CORE-1342). A submodule is not named: `notCheckedOut` reads those.
   * With beforeSetup, include files no longer as the checkout wrote them, even if git reports a clean tree.
   * Each path as pathText gives it. Throws when git cannot read the index.
   */
  leftOut: (cwd: string, beforeSetup?: SetupFiles) => string[];
  /**
   * The paths, relative to the root of the work tree at `cwd`, of its files git does not ignore, tracked or not: what
   * `tree` reads. A checked-out submodule, or a repository nested in the work tree, is not itself listed: its own files
   * are, by their path from the root, read the same way. Any other directory git lists, such as a submodule that is not
   * checked out, is left out. A tracked file that is gone is listed. Each path as pathText gives it, after the path of
   * the submodule that holds it; give it to the file system through pathBytes. Throws when git fails, or when the path
   * of a checked-out submodule or nested repository is not UTF-8, since git cannot be started in it.
   */
  files: (cwd: string) => string[];
  /** True when git has an author and a committer identity for a commit made in `cwd`. */
  canCommit: (cwd: string) => boolean;
  /**
   * Creates branch `branch` at `base` and checks it out in a new worktree at `path`, every file of it, whatever sparse
   * checkout the checkout at `root` has: in a partial clone, git fetches the contents it lacks, when it may (createGit),
   * asking for no password, and the checkout is killed after `limitMs` (WORKTREE_CHECKOUT_TIMEOUT_MS by default). The parent directory is
   * created. Returns what git converts in `base` through the filters its own `.gitattributes` name, and the settings of
   * Git LFS and git-crypt in git's configuration, which the run records before its first step and every other call here
   * takes (CORE-1369). Throws too, saying what to do, for a base
   * whose checkout a round after an agent turn would not take (CORE-1370): a file that none of those filters converts and
   * `checkOutAlone` would name, or one git would record otherwise from there with those filters alone; and a secret it holds in plaintext under git-crypt,
   * however that is set up (CORE-1616). It reads every file twice. With `objects`,
   * a copy of the base's commit and trees (copyRepositoryObjects), the checkout is held against the base there, and a
   * base git read another tree for is refused (CORE-1535): the files' ids are the copy's, and nothing is written to it
   * but the blobs the comparison has to open.
   * When it throws, the branch it created is gone: deleted only from `base`, and only once no worktree has it checked
   * out. When it cannot be deleted, the error says the branch is kept and why. A branch of that name that was already
   * there is never deleted.
   */
  addWorktree: (
    root: string,
    path: string,
    branch: string,
    base: string,
    limitMs?: number,
    objects?: string,
  ) => Conversions;
  /**
   * Commits every change in the work tree at `cwd`, untracked files included, even when there is none: the commit holds
   * the tree whose id `tree` gives with the same `conversions`, before its "+", but for a file that another filter
   * converts, which runs here and not for `tree`. So does a Git LFS extension. A file that only such a filter changed, and
   * not the turn, stays as `before` holds it (CORE-1532), unless the turn is what put it under the filter, or set the
   * filter up: `programs`, what `cleanPrograms` gave just before the turn, says which filters were there. Without it each is
   * taken for one that was. Nothing is committed inside a submodule.
   * What a filter leaves running in the process group of its git is killed once that git has ended (CORE-1379). A signal
   * that stops the driver meanwhile is passed on to that group first (runProcess). What a filter that `conversions` does
   * not record writes in the work tree meanwhile is taken back, unless git ignores it (undoesWrites, CORE-1613).
   * Rejects, and commits nothing, when a filter fails on a file that differs from `before`, the commit the turn started
   * from, HEAD by default, or that the turn put under it: git would commit the file as it is unless the filter is `required`
   * (CORE-1546, CORE-1614). Rejects too when it has not ended after `limitMs` (COMMIT_TIMEOUT_MS by default): its git and
   * the filter are killed. The index is then as the turn left it, and so are the refs.
   *
   * The commit is made on the one HEAD names when it is called, and goes to the branch `place` names, of the repository at
   * its `root`: that branch alone moves, from where it is now, whatever HEAD names by then, and HEAD is put back on it. A turn,
   * or a filter meanwhile, can point HEAD at a branch of a person's (CORE-1643). Rejects when that commit would show elsewhere
   * too (leadTo), when HEAD names a branch that another worktree has checked out, which git refuses to switch to, or one with
   * no commit, when the worktree's `.git` names a git directory other than the run's own, and when the branch would lose
   * `before` or a commit the turn made there. Nothing of `before` is lost where the last commit it shares with HEAD's holds
   * the same files, as when a turn goes back to a branch on which an earlier one committed everything: the commit then goes
   * on a join of the two, unless HEAD holds a commit beyond `before` that one of `ledTo`, the ids the refs led to just before
   * the turn, holds (CORE-1660). Without `place` it goes to the branch HEAD names when it is called.
   */
  commitAll: (
    cwd: string,
    message: string,
    conversions?: Conversions,
    before?: string,
    limitMs?: number,
    programs?: ReadonlyMap<string, string>,
    place?: { root: string; branch: string },
    known?: ReadonlySet<string>,
    ledTo?: readonly string[],
  ) => Promise<void>;
  /** The program that git's configuration at `cwd` cleans files with, by the name of each filter that has one. */
  cleanPrograms: (cwd: string) => ReadonlyMap<string, string>;
  /**
   * The files on disk in the work tree at `cwd` that the index does not hold by the name they have there, those git ignores
   * left out. Read just before a turn, they are what `commitAll` takes as `known`: a name on disk that is another than the
   * index's in letter case alone, and was so before the turn, is no rename of the turn's. Rejects when git cannot list them,
   * or has not ended after `limitMs`, by default FILTERS_TIMEOUT_MS.
   */
  unlisted: (cwd: string, limitMs?: number) => Promise<ReadonlySet<string>>;
  /**
   * Leaves in the run's worktree `path`, of the repository at `root`, the commit its HEAD points to and nothing else, as
   * a new checkout holds it: everything but its own `.git` is removed, files git ignores and what git never lists
   * included, and the commit is checked out into a new index, every file of it whatever sparse checkout is set, so a
   * file the old one held marked skip-worktree, or one a sparse checkout leaves out, is written too. Two things stay.
   * The files `keep` names, relative to `path`, are not touched. And a checked-out submodule whose recorded commit is
   * another than `before`, a commit or a tree, records for it, at any depth, is left checked out at that commit, every
   * file of it whatever sparse checkout its repository sets, with nothing else in it: the gate has to run on it
   * (CORE-1277).
   *
   * Last, each submodule's git directory that is the run's, those under `modules/` in the worktree's own and the `.git`
   * directory of a submodule left checked out, is made again as git clones it, with its objects and refs
   * (renewRepositories, CORE-1375): the setup command's `git submodule update` then starts no program that an agent turn
   * named there. A repository elsewhere that the `.git` of such a submodule names is only read.
   *
   * Refused before anything is removed, as `removeWorktree` refuses: a path that is not named by a run id, that git does
   * not record as a worktree of this repository, or whose directory is not that worktree any more, a symbolic link or
   * another repository in its place included, or whose own git directory shares another one; and one that another file
   * system is mounted in, or in the git directory of a submodule. No symbolic link in it is
   * followed. With `setAside`, only the files of the commit are removed, which the caller knows to be as the commit holds
   * them, and any other is moved to a new directory beside the worktree, whose path is returned; null when none was.
   * With `objects`, an object directory, the commit is checked out from the objects there instead of the repository's,
   * and every file is read back against it; a moved submodule's commit is first copied there from the submodule's own
   * repository (CORE-1383), and checked out and read back the same way. Neither checkout fetches anything: an object
   * neither `objects` nor the repository holds, or the submodule's lacks, fails it.
   * Throws when something cannot go, or the commit cannot be checked out.
   *
   * No filter runs at the checkout but those of `conversions`, as recorded before the run's first step (CORE-1369): any
   * other is turned off, whatever configuration defines it (filtersOff, CORE-1345, CORE-1393). At the checkout of a moved
   * submodule those run that git's other configuration defines there too, and no file of a submodule inside it is
   * written, whatever its `submodule.recurse` says (CORE-1383). Then every
   * file of the commit is read back from the work tree, its executable bit included: one that git wrote
   * otherwise than the commit holds it, converted by a filter, an attribute or a setting that the repository's git directory or git's configuration
   * holds, makes it throw, naming the file, with what was set aside (CORE-1345); so does one the run changed under a
   * filter of `conversions` that cannot be judged (readBack says which). Two still count as the commit's, besides a file
   * `conversions` records: a
   * file git writes the same way from the commit and its own `.gitattributes` alone, and one the `.gitattributes` of
   * `before` and those of the commit both keep in Git LFS that holds the content its pointer names. A file a sparse checkout left out is not
   * counted. The files of a submodule left checked out are read back the same way against its recorded commit, and are
   * named by their path from `path`; its own `.gitattributes` alone say which are in Git LFS (CORE-1368).
   */
  checkOutAlone: (
    root: string,
    path: string,
    request: {
      keep: readonly string[];
      before: string;
      setAside: boolean;
      beforeSetup?: SetupFiles;
      objects?: string;
      conversions?: Conversions;
    },
  ) => string | null;
  /**
   * True when every file the work tree at `cwd` holds that git does not ignore is as `commit` holds it, though some may
   * be missing: what `checkOutAlone` leaves when it is cut short. What its submodules hold is not read.
   */
  holdsOnly: (cwd: string, commit: string, conversions?: Conversions) => boolean;
  /**
   * The commit that `squash` is to put in the place of the branch's iterations, `base..tip`: a new one on `base` that holds
   * the tree of `tip` and the request's message, which ends with a trailer, with one more trailer, a random one, so its id
   * cannot be known beforehand; `candidate` keeps it. Or the one the branch is at when it was squashed before. Null on a
   * branch that is not at `tip` and not squashed from it. Throws when something else leads to the branch or to `candidate`,
   * and would move with it. `repo` is any directory of the repository, its git directory
   * included.
   */
  squashCommit: (repo: string, request: SquashRequest) => string | null;
  /**
   * Moves the branch from `tip` to `commit`, what `squashCommit` gave, and points `ref` at `tip`: throws, and moves nothing,
   * when something else leads to `ref`. When something else moved with the branch, or it cannot tell, it moves the branch
   * back and throws. So it does when a git of that look does not end in time (SQUASH_LOOK_TIMEOUT_MS), and says so when the
   * branch may not be back, with the command that puts it back. Done again after it was done, it changes nothing; on a branch
   * that is at neither, it points `ref` at `tip` all the same and throws. `repo` is any directory of the repository, its git
   * directory included: it writes refs only, so it needs no worktree.
   */
  squash: (repo: string, request: SquashRequest & { commit: string | null }) => void;
  /**
   * The commit the run's branch is at when `candidate` names it too and it is not `tip`, else null: a squash whose look is not
   * known to have passed, since `squash` deletes that ref once it did. Reads only. Throws a ReadTimeLimitError when git has not
   * said after `limitMs`, HEAD_TIMEOUT_MS by default: a FIFO can stand in the place of either ref.
   */
  leftAtSquash: (
    repo: string,
    refs: Pick<SquashRequest, "branch" | "candidate" | "tip">,
    limitMs?: number,
  ) => string | null;
  /**
   * True when `ancestor` is `commit` or in its history, false when it is not, read from the repository at `repo`, any
   * directory of it, its git directory included. Each commit's parents are read as it records them: no replace ref,
   * grafts file or commit-graph file gives it others. `shallow` is read as it is: a shallow clone holds no parents past
   * it. Throws, with git's message, when git cannot read either commit.
   */
  isAncestor: (repo: string, ancestor: string, commit: string) => boolean;
  /**
   * Points `ref` at `tip`, as `squash` does first, so the run's last commit stays reachable once its worktree is removed:
   * for a green run that is not squashed and will not be. Throws when something else leads to `ref`. `repo` is any
   * directory of the repository.
   */
  keepIterations: (repo: string, ref: string, tip: string) => void;
  /**
   * What of the repository at `root` also leads to the branch `branch`, in words, but for HEAD of the worktree at `path`:
   * a ref that is another name for it, or a link to its file, and HEAD of another worktree. A commit to that branch moves
   * each of them, and each names no commit once it is deleted. No symbolic ref of another worktree's own is read, such as
   * one under its `refs/bisect/`.
   */
  leadTo: (root: string, branch: string, path?: string) => string[];
  /**
   * Deletes branch `branch` when it is still at `at` and nothing else leads to it (leadTo). A branch that moved, is gone or
   * has another name makes it throw.
   */
  deleteBranch: (root: string, branch: string, at: string) => void;
  /**
   * Removes the run's worktree at `path`, whose name must be a run id, and its record in the repository at `root`. Only
   * git removes the directory, once it has checked that it is still the worktree. A worktree whose directory, or the
   * directories above it, are gone has only its own record removed, by git. No other worktree's record is touched. The
   * run's record is found through the real path of the directories above `path`, a symbolic link among them whose
   * target is gone followed all the same, never through a symbolic link at `path`. A directory git does not know as a
   * worktree, a locked worktree, and a run whose worktree git records at another path, are refused. When git fails,
   * nothing more is removed, and it throws with what git said and with what lets clean remove the run, chosen from
   * whether git still records the worktree and whether anything is at `path`. Throws when git still records the worktree
   * afterwards.
   */
  removeWorktree: (root: string, path: string) => void;
  /**
   * Deletes every ref under `prefix`, which ends with a slash, and one in its place, but `keep`, and returns their names. One that leads to
   * another ref is deleted itself, not what it leads to.
   */
  deleteRefs: (root: string, prefix: string, keep?: string) => string[];
  /**
   * The submodule commits that `tips` record, at any depth, and `base` does not, whose only copy is in a repository that
   * removing the run's worktree at `worktree` deletes: a submodule's git directory under the worktree's own git
   * directory, or a `.git` directory inside the worktree. A copy is not the only one when a remote-tracking ref of that
   * repository reaches the commit, or a ref under `refs/` of the checkout's own repository of the same submodule does,
   * when no object directory that repository reads is one removing the worktree deletes. A tip that names no commit is
   * passed over; a base that names none is the empty tree. Reads only, and fetches nothing, not even for a partial
   * clone. Throws when git cannot compare a tip or read a repository that may hold a copy.
   */
  onlyCopies: (root: string, request: { worktree: string; base: string; tips: readonly string[] }) => OnlyCopy[];
}

/**
 * The most a git call may print on standard error, or on standard output when it is read whole. A listing that grows
 * with the index or a tree is not read whole: eachRecord reads it from a file.
 */
const GIT_BUFFER = 64 * 1024 * 1024;

/**
 * The name of each hook that a listing of `git config --null --name-only --get-regexp ^hook\\.` defines: the part of
 * each `hook.<name>.<key>` between its first dot and its last, which may be empty (`[hook ""]`, `hook..command`). A key
 * with only one dot, such as `hook.jobs`, names none.
 */
export function hookNames(listing: string): string[] {
  const names = new Set<string>();
  for (const key of listing.split("\0")) {
    const last = key.lastIndexOf(".");
    if (key.startsWith("hook.") && last >= "hook.".length) names.add(key.slice("hook.".length, last));
  }
  return [...names];
}

/**
 * `env` with each hook of `names` turned off (`hook.<name>.enabled=false`), appended to GIT_CONFIG_PARAMETERS, the
 * variable `git -c` passes on. git reads it after GIT_CONFIG_COUNT and after what `env` already passes in it, so an
 * inherited `-c hook.<name>.enabled=true` cannot turn a hook back on. Each key and value is quoted, a `'` written as
 * `'\''`, which `-c` does not do: it cuts a name at its first "=". git names a hook in its configuration from 2.54.
 */
export function withHooksOff(env: NodeJS.ProcessEnv, names: readonly string[]): NodeJS.ProcessEnv {
  return withSettings(
    env,
    names.map((name) => [`hook.${name}.enabled`, "false"]),
  );
}

/**
 * `env` with `settings`, each a key and its value, appended to GIT_CONFIG_PARAMETERS, the variable `git -c` passes on.
 * Returned as it is when they are already the last ones there.
 */
export function withSettings(
  env: NodeJS.ProcessEnv,
  settings: readonly (readonly [key: string, value: string])[],
): NodeJS.ProcessEnv {
  const quote = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;
  const added = settings.map(([key, value]) => `${quote(key)}=${quote(value)}`).join(" ");
  const given = env.GIT_CONFIG_PARAMETERS ?? "";
  if (added === "" || given === added || given.endsWith(` ${added}`)) return env;
  return { ...env, GIT_CONFIG_PARAMETERS: given === "" ? added : `${given} ${added}` };
}

/** How a git call runs besides its arguments. */
interface GitCall {
  /** `createGit`'s environment, or one built from it, such as with GIT_INDEX_FILE. */
  env: NodeJS.ProcessEnv;
  /** Standard input, as bytes; none by default. */
  input?: Buffer | undefined;
  /** Where standard output goes: a pipe by default, read whole up to GIT_BUFFER. */
  stdout?: "pipe" | "ignore" | number;
  /** The milliseconds after which git is killed, with SIGKILL, which it cannot ignore; no limit by default. */
  timeout?: number;
  /** Standard output and error as git wrote their bytes, for a listing of paths; decoded as UTF-8 by default. */
  bytes?: true;
}

/**
 * Runs git (gitProgram) with `args` in `cwd`, with DRIVER_CONFIG first. Every git call here goes through this but those
 * of a turn's commit that may start a filter, or that read or move refs (runGit): this one holds the driver until git ends, signals included. With an environment that is
 * `supervised` git has a limit, leads a process group of its own, and ends with the driver (SUPERVISOR), but for one that `writes`. A call
 * that writes runs with an environment from hooksOff, read by the operation it is part of, so a hook that the setup
 * command or an agent turn configured before it is off too. GIT_OPTIONAL_LOCKS=0 keeps a status, this one or the one
 * git starts in a repository inside the work tree to ask whether it changed, from refreshing that repository's index
 * and writing it: the write would run a hook that repository's configuration names. The writes a call is asked for
 * still happen. An undefined `cwd` runs git in this process's directory. A result with an error has no status: a git
 * whose output passes GIT_BUFFER can still exit 0, and the part of its output that was read would count as the whole.
 */
function spawnGit(cwd: string, args: readonly string[], call: GitCall & { bytes: true }): SpawnSyncReturns<Buffer>;
function spawnGit(cwd: string | undefined, args: readonly string[], call: GitCall): SpawnSyncReturns<string>;
function spawnGit(cwd: string | undefined, args: readonly string[], call: GitCall): SpawnSyncReturns<string | Buffer> {
  const { [MARK]: mark, [SUPERVISED]: beside } = call.env as MarkedEnv;
  const limit = call.timeout ?? beside?.limitMs;
  const [program, ...given] = [...(mark?.prefix ?? []), ...argvOf(cwd, args, call.env)] as [string, ...string[]];
  const result = spawnSync(program, given, {
    cwd,
    env: { ...(beside === undefined ? call.env : besideShell(call.env).shell), ...NO_OPTIONAL_LOCKS },
    encoding: call.bytes === true ? "buffer" : "utf8",
    input: call.input,
    stdio: [
      call.input === undefined ? "ignore" : "pipe",
      call.stdout ?? "pipe",
      "pipe",
      ...(mark === undefined ? [] : [mark.file]),
      ...(beside === undefined ? [] : [...(mark === undefined ? ["ignore" as const] : []), "pipe" as const]),
    ],
    maxBuffer: GIT_BUFFER,
    timeout: limit,
    // Also sent when the output passes maxBuffer: a call with no limit gets SIGTERM then, so git removes its lock files.
    // The shell beside a git that `writes` ignores it, and ends git at the same limit itself, with SIGTERM first.
    killSignal: limit === undefined || beside?.writes ? "SIGTERM" : "SIGKILL",
    // Node takes it for spawnSync as for spawn, and documents it for spawn alone: test/fixtures/supervised-git.test.ts
    // holds it. In the group of the driver, SUPERVISOR would find no group of its own, and signal nothing.
    ...(beside !== undefined && { detached: true }),
  });
  if (beside !== undefined) {
    // What git exited with, which the shell says before it kills its group, itself with it, so that nothing a filter left
    // there holds git's output. Nothing when it was killed first, at the limit: then the group still has the shell's id.
    // Without it no git is known to have ended well.
    const said = String(result.output?.[4] ?? "");
    Object.assign(result, said === "" ? { status: null } : { status: Number(said), signal: null });
    if (said === "" && result.pid > 0) endGroupOf(result.pid);
  }
  if (result.error === undefined) return result;
  if (beside !== undefined && (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
    const cause = `${beside.what} was killed at its limit of ${(limit ?? 0) / 1000}s`;
    return { ...result, status: null, error: new Error(`${cause}, in git ${args.join(" ")}`, { cause }) };
  }
  // A git that fails before it has read all of its input closes the pipe: its status and what it said tell why (CORE-1546).
  const { error, ...failed } = result;
  if ((error as NodeJS.ErrnoException).code === "EPIPE" && (result.status ?? 0) !== 0) return failed;
  // Node's message names the program and the code alone, no path of the work tree. A stop shows it whole: the bare code
  // of a git that did not start would read as a file that is not there (CORE-1659).
  return { ...result, status: null, error: Object.assign(error, { cause: error.message }) };
}

/** Under this key an environment tells spawnGit the mark of its gits. It is no variable's name: no process gets it. */
const MARK = Symbol("mark");
type MarkedEnv = NodeJS.ProcessEnv & { [MARK]?: Mark | undefined; [SUPERVISED]?: Supervised };

/** Under this key an environment says what its gits do and how long each may take: spawnGit runs them under SUPERVISOR. */
const SUPERVISED = Symbol("supervised");
interface Supervised {
  /** For a message: "the read of the work tree". */
  what: string;
  limitMs: number;
  /**
   * True for a git that writes a ref. The shell beside it counts its limit, so it has all of it also when the driver goes.
   * Past it git gets SIGTERM first, so that it leaves no lock file.
   */
  writes?: true | undefined;
}

/**
 * How long one git may take that starts the filters a run recorded, or that reads a `.gitattributes` or a `.gitignore` of the
 * run's work tree, where a turn or a gate command can put a FIFO, outside the commit of a turn. A default, not measured
 * (CORE-1606).
 */
export const FILTERS_TIMEOUT_MS = WORKTREE_CHECKOUT_TIMEOUT_MS;

/**
 * The script of SUPERVISOR, which ends the group once the shell command `until` has ended: there, the read of the driver's
 * pipe. For a git that `writes` it is a `sleep` as long as that git's limit (argvOf), and that read where no `sleep` can run,
 * as with a PATH that holds none: without it git would be ended as it starts.
 */
const supervisor = (until: string): string =>
  'exec 9<&0; "$@" <&9 9<&- 4<&- & git=$!; trap "" HUP INT PIPE TERM; exec 9<&- 2>/dev/null; ' +
  `{ ${until}; kill -TERM "-$$"; i=0; ` +
  'while [ "$i" -lt 50 ] && kill -0 "$git"; do i=$((i + 1)); sleep 0.1; done; kill -KILL "-$$"; } ' +
  '</dev/null >/dev/null & beside=$!; wait "$git"; code=$?; ' +
  'kill -KILL "$beside"; wait "$beside"; echo "$code" >&4; kill -KILL "-$$"';

/**
 * Runs its arguments, and stands beside that program in the process group it leads. No handler of the driver runs while
 * spawnSync waits, so the driver cannot pass a signal on. Descriptor 4 is a pipe whose other end the driver alone holds: the
 * read ends when the driver goes, by any signal. The group then gets SIGTERM, so that git removes its lock files, and SIGKILL
 * once git has ended, or 5 seconds later. The program gets the shell's own standard input, which a shell gives to nothing it
 * starts in the background, and not the pipe. What the shell itself says of a killed process is no word of git's. The shell
 * ignores the signals that a filter can send its whole group, with `kill 0`: without it what stands beside git would hold the
 * driver up to the limit. SIGPIPE too, so that a shell that finds no driver to tell the exit code still ends the group.
 * For any POSIX shell: `/bin/sh` is dash on Debian and Ubuntu, and bash 3.2 on macOS. busybox's `kill` takes the `--` after
 * `-s TERM` for a process id, and fails: so `-TERM`. The shell waits for what stands beside git, which nothing else does where
 * process 1 is a container's own program. What a caller exported for its shells is kept from this one (besideShell).
 */
export const SUPERVISOR = supervisor("read -r _ <&4");

/**
 * What bash, which `/bin/sh` is on macOS, takes from its environment, as a Makefile or a login profile can export it. In
 * SHELLOPTS, `errexit` would end the shell at the first git to exit with 1, while what stands beside git holds the driver's
 * pipe up to the limit, and `noexec` would start no git at all. TMOUT would end `read`, and so git, after that many seconds.
 * A function named `wait` or `kill` would stand in for the shell's own.
 */
const SHELL_READS = /^(?:SHELLOPTS$|BASHOPTS$|TMOUT$|BASH_FUNC_)/;

/**
 * `env` for the shell of SUPERVISOR, without what SHELL_READS names, and what gives those to git, before git's own arguments:
 * a filter gets them as it does at the commit. But not `monitor`, with which a filter's shell would put what it starts in
 * other process groups, which end with nothing here.
 */
function besideShell(env: NodeJS.ProcessEnv): { shell: NodeJS.ProcessEnv; git: string[] } {
  const entries = Object.entries(env);
  const kept = entries.flatMap(([name, value]) => {
    if (value === undefined || !SHELL_READS.test(name)) return [];
    const options = value.split(":").filter((option) => option !== "monitor");
    return [`${name}=${name === "SHELLOPTS" ? options.join(":") : value}`];
  });
  return {
    shell: Object.fromEntries(entries.filter(([name]) => !SHELL_READS.test(name))),
    git: kept.length === 0 ? [] : ["/usr/bin/env", ...kept],
  };
}

/** Kills what is left of the process group that `leader` led. */
function endGroupOf(leader: number): void {
  try {
    process.kill(-leader, "SIGKILL");
  } catch {
    // Nothing is left in it.
  }
}

const marking = (mark: Mark | undefined): MarkedEnv => (mark === undefined ? {} : { [MARK]: mark });

/**
 * The program and the arguments of a git call: gitProgram, DRIVER_CONFIG, NAMES_APART where `cwd` needs it, `args`; after
 * SUPERVISOR where `env` says so.
 */
function argvOf(cwd: string | undefined, args: readonly string[], env: NodeJS.ProcessEnv): [string, ...string[]] {
  const names = cwd !== undefined && tellsLetterCaseApart(cwd) ? NAMES_APART : [];
  const git: [string, ...string[]] = [gitProgram(env), ...DRIVER_CONFIG, ...names, ...args];
  const beside = (env as MarkedEnv)[SUPERVISED];
  if (beside === undefined) return git;
  const script = beside.writes ? supervisor(`sleep ${beside.limitMs / 1000} || read -r _ <&4`) : SUPERVISOR;
  return ["/bin/sh", "-c", script, "sh", ...besideShell(env).git, ...git];
}

const NO_OPTIONAL_LOCKS = { GIT_OPTIONAL_LOCKS: "0" };

/**
 * What git runs with in a work tree whose file system tells letter case apart, whatever `core.ignoreCase` the
 * repository sets. git sets it for the file system of the repository, and a run's worktree can be on another; a turn can
 * set it too. With it, `git add --all` passes over `Impl.js` beside a tracked `impl.js`: the commit would lack a file
 * the turn wrote, or both names of one it renamed, and a file a gate command wrote would not show (CORE-1372).
 */
const NAMES_APART = ["-c", "core.ignoreCase=false"];

/**
 * True when `dir` is the top of a work tree whose file system takes `.git` and `.GIT` for two names. An entry of the
 * second name may be there beside the first, one a turn made: both are then listed.
 */
function tellsLetterCaseApart(dir: string): boolean {
  if (lstatIfPresent(join(dir, ".git")) === undefined) return false;
  if (lstatIfPresent(join(dir, ".GIT")) === undefined) return true;
  const names = readdirSync(dir);
  return names.includes(".git") && names.includes(".GIT");
}

/** The git that lists the files on disk that the index does not hold by the name they have there, those git ignores left out. */
const UNLISTED = ["-c", "core.ignoreCase=false", "ls-files", "--others", "--exclude-standard", "-z"];

const NO_NAMES: ReadonlySet<string> = new Set();

/** True when the work tree at `cwd` finds by `path` the entry that it lists as `listed`: no hard link to that file. */
function isOneFile(cwd: string, path: string, listed: string): boolean {
  const [one, other] = [path, listed].map((name) => lstatIfPresent(within(cwd, pathBytes(name))));
  if (one === undefined || one.ino !== other?.ino || one.dev !== other.dev) return false;
  return one.nlink === 1 || !isListed(cwd, path);
}

/** True when the work tree at `cwd` lists `path` by the very names it has. */
function isListed(cwd: string, path: string): boolean {
  const names = path.split("/");
  return names.every((name, at) => {
    const dir = within(cwd, pathBytes(names.slice(0, at).join("/")));
    return readdirSync(dir, { encoding: "buffer" }).some((entry) => pathText(entry) === name);
  });
}

/** One git that stages: its arguments, its standard input, and what reads the file its standard output goes to. */
interface StagingCall {
  args: readonly string[];
  input?: Buffer | undefined;
  read?: (fd: number) => void;
  /** True for a git that exits with 1, and prints nothing, when it finds none of what it is asked for: no failure. */
  none?: true | undefined;
}

/** Runs one git of a turn's commit (runGit), with the environment of that commit or the one it is given. */
type RunStaging = (call: StagingCall, env?: NodeJS.ProcessEnv) => Promise<void>;

/** One that an index holds otherwise than a commit, with the id the commit holds it with, null for none. */
interface StagedFile extends IndexEntry {
  was: string | null;
}

/** One that git has to clean at a turn's commit (turnsFiles). */
interface TurnsFile extends IndexEntry {
  /** True when it is not on disk, and the index marks it skip-worktree. */
  leftOut: boolean;
}

/**
 * The filters git's configuration cleans with at a turn's commit: each one's name, with true for one that the gits which
 * stage the turn's files require, those the turn set up, and the environment of a git that starts none of them.
 */
interface Cleaning {
  cleaning: ReadonlyMap<string, boolean>;
  setUp: ReadonlySet<string>;
  off: NodeJS.ProcessEnv;
}

/** The files that give attributes, in every directory, as a pathspec. */
const ATTRIBUTES_FILES = ":(top,glob)**/.gitattributes";

/** The start of the year 2100, in seconds: a time later than any file's, which git's index can hold. */
const NO_FILES_TIME = 4_102_444_800;

/** The record `git update-index --index-info` takes for a file, by its path as pathText gives it. */
function indexRecord(path: string, mode: string, id: string): Buffer {
  return Buffer.concat([Buffer.from(`${mode} ${id}\t`), pathBytes(path)]);
}

/** A turn is not committed while a program that git started for its commit may still run: `left` says which. */
class LeftRunningError extends Error {
  constructor(readonly left: LeftRunning) {
    super(left.why, { cause: left.why });
  }
}

/** The most of a git's standard error that the error of a failed one holds, in bytes: its end. */
const SAID_BYTES = 64 * 1024;

/**
 * Runs a git of a turn's commit, which may start a filter an agent turn set or changed, with what spawnGit gives any
 * other, but through runProcess: git leads a process group of its own, which gets each signal that stops the driver, and
 * which is killed once git exits, or past `deadline`, a time of performance.now() that `limitMs` set (CORE-1546).
 * Standard input and output are files: runProcess hands on text, and a path is bytes. Rejects as outputOf throws.
 */
async function runGit(
  cwd: string,
  { args, input, read, none }: StagingCall,
  {
    env,
    deadline,
    limitMs,
    signals,
    mark,
    what = "the commit",
  }: {
    env: NodeJS.ProcessEnv;
    deadline: number;
    limitMs: number;
    signals: SignalHold;
    /** For the gits of a turn's commit: one that only reads the configuration starts no program, and leaves nothing. */
    mark?: Mark;
    what?: string;
  },
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-git-"));
  const fds: number[] = [];
  const open = (name: string, flags: string): number => {
    const fd = openSync(join(dir, name), flags, 0o600);
    fds.push(fd);
    return fd;
  };
  try {
    const stdout = open("out", "w+");
    if (input !== undefined) writeFileSync(join(dir, "in"), input, { mode: 0o600 });
    const stdin = input === undefined ? "ignore" : open("in", "r");
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Removed below, as in eachOutput.
    }
    const said = createTail(SAID_BYTES);
    const ended = await runProcess({
      argv: argvOf(cwd, args, env),
      cwd,
      env: { ...env, ...NO_OPTIONAL_LOCKS },
      stdin,
      stdout,
      output: said.push,
      // Not recorded: a driver killed with SIGKILL leaves this git to the person.
      onStart: () => {},
      ownGroup: true,
      signals,
      ...(mark !== undefined && { mark }),
      timeoutMs: Math.max(1, Math.ceil(deadline - performance.now())),
    });
    if (ended.timedOut) {
      const cause = `${what} was killed at its limit of ${limitMs / 1000}s`;
      const why = `${cause}, in git ${args.join(" ")}: ${said.text().trim() || "git said nothing"}`;
      throw new ReadTimeLimitError(why, { cause });
    }
    if ("spawnError" in ended) throw new Error(ended.spawnError);
    if (ended.exitCode !== 0 && !(none && ended.exitCode === 1)) throw failure(args, said.text(), ended.exitCode);
    read?.(stdout);
  } finally {
    for (const fd of fds) closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Runs a git with runGit and gives what it printed, as its bytes. */
async function printedBy(cwd: string, call: StagingCall, how: Parameters<typeof runGit>[2]): Promise<Buffer> {
  let printed = Buffer.alloc(0);
  const read = (fd: number): void => {
    printed = Buffer.alloc(fstatSync(fd).size);
    for (let at = 0; at < printed.length; ) at += readSync(fd, printed, at, printed.length - at, at);
  };
  await runGit(cwd, { ...call, read }, how);
  return printed;
}

/** Runs a git of `readAsJudge`, with `input` as its standard input, and gives what it printed, as its bytes. Rejects when it fails. */
export type ReadGit = (args: readonly string[], input?: Buffer) => Promise<Buffer>;

/** Throws once the reading has passed its limit: for what it does between two gits. */
export type InTime = () => void;

/**
 * What `read` makes of the repository at `cwd` with gits that judge a run (judgeEnv, DRIVER_CONFIG): they start no hook, no
 * core.fsmonitor and no transport, whatever an agent turn wrote there. Each runs as a git of a turn's commit does (runGit):
 * a signal to the driver ends it, and all of them end together `limitMs` after the first starts, for `what` they are.
 */
export async function readAsJudge<T>(
  cwd: string,
  env: NodeJS.ProcessEnv,
  { what, limitMs }: { what: string; limitMs: number },
  read: (git: ReadGit, inTime: InTime) => Promise<T>,
): Promise<T> {
  const judged = withoutFetch(judgeEnv(env));
  // It makes `git config`, and no other command, read only the file it names.
  delete judged.GIT_CONFIG;
  const signals = holdSignals();
  const deadline = performance.now() + limitMs;
  const inTime = (): void => {
    if (performance.now() > deadline)
      throw new ReadTimeLimitError(`${what} was ended at its limit of ${limitMs / 1000}s`);
  };
  try {
    const given = await read(async (args, input) => {
      // A reading that goes on without a git that the limit ended starts no other.
      inTime();
      return printedBy(cwd, { args, input }, { env: judged, deadline, limitMs, signals, what });
    }, inTime);
    // Also when `read` went on without the git that the limit ended.
    inTime();
    return given;
  } finally {
    await signals.release();
  }
}

/** `run` under one hold on the signals that stop the driver, given back once it has ended. */
function holding<Given extends unknown[]>(
  run: (signals: SignalHold, ...given: Given) => Promise<void>,
): (...given: Given) => Promise<void> {
  return async (...given) => {
    const signals = holdSignals();
    try {
      await run(signals, ...given);
    } finally {
      await signals.release();
    }
  };
}

/**
 * The error of a git that failed, with what it `said`, or how it `ended` when it said nothing. Its `cause` is the one line
 * that says why: the last that starts with `fatal: `, git's own, which it ends with, after those of what it started, such
 * as a filter whose program is not there; else the first.
 */
function failure(args: readonly string[], said: string, ended: number | NodeJS.Signals | null): Error {
  const text = said.trim() || `git exited with ${ended}`;
  const lines = text.split("\n");
  const cause = lines.findLast((line) => line.startsWith("fatal: "))?.slice("fatal: ".length) ?? lines[0];
  return new Error(`git ${args.join(" ")} failed: ${text}`, { cause });
}

/** The standard output of `result`, git's run of `args`; throws with what git said when it failed (failure). */
function outputOf<Output extends string | Buffer>(args: readonly string[], result: SpawnSyncReturns<Output>): Output {
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) throw failure(args, result.stderr.toString(), result.status ?? result.signal);
  return result.stdout;
}

/** The gits that list the settings of hooks, by their names, and those of PROGRAM_SETTINGS: each exits with 1 for none. */
const HOOK_SETTINGS = ["config", "--null", "--name-only", "--get-regexp", "^hook\\."];
const PROGRAMS = ["config", "--null", "--show-scope", "--get-regexp", PROGRAM_SETTINGS];

/** `env` with every hook that the configuration at `cwd` names turned off: see hookNames and withHooksOff. */
function hooksOff(cwd: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const listed = spawnGit(cwd, HOOK_SETTINGS, { env });
  // 1: no key matched.
  if (listed.status === 1 && listed.error === undefined) return env;
  return withHooksOff(env, hookNames(outputOf(HOOK_SETTINGS, listed)));
}

/**
 * The settings that turn off, by its name, each filter git's configuration defines, from a listing of PROGRAM_SETTINGS
 * (configRecords), and that pin each setting of `recorded`, what a run recorded before its first step (CORE-1369). An
 * agent turn can write a filter in the repository's own configuration (CORE-1345), and what one of the user's or the
 * system's runs may be a file a turn can write (CORE-1393). So each key of `FILTER_KEYS` that `listing` sets for a filter,
 * named as hookNames reads a name, and that `recorded` does not hold, is empty, a program that runs nothing, and
 * `required` false, so that git takes the file as it is. A key that nothing sets is left out: a `process` set empty would
 * stop git from using a recorded `clean` or `smudge`. A recorded setting is pinned also when no configuration sets it any
 * more.
 */
export function filterSettings(
  listing: string,
  recorded: Readonly<Record<string, string>> = {},
): [key: string, value: string][] {
  const keys = new Set(configRecords(listing).map(({ key }) => key));
  return [
    ...[...keys]
      .filter((key) => filterKey(key) !== null && !Object.hasOwn(recorded, key))
      .map((key): [string, string] => [key, key.endsWith(".required") ? "false" : ""]),
    ...Object.entries(recorded),
  ];
}

/** git's listing of PROGRAM_SETTINGS in its configuration at `cwd`, read with `gitArgs` first: empty when it has none. */
function programListing(cwd: string, env: NodeJS.ProcessEnv, gitArgs: readonly string[] = []): string {
  const args = [...gitArgs, ...PROGRAMS];
  const listed = spawnGit(cwd, args, { env });
  // 1: no key matched.
  if (listed.status === 1 && listed.error === undefined) return "";
  return outputOf(args, listed);
}

/**
 * What the setup command's git reads each commit with: a clone it makes of a repository on this machine gets the
 * commit-graph file of that one, which can give a commit another tree, and no round has made that clone again (CORE-1375).
 */
const CLONED_AS_RECORDED = [["core.commitGraph", "false"]] as const;

/** The settings that name a program `git submodule update` starts in the superproject, or a git directory it runs in. */
const SETUP_PROGRAMS = "^(submodule\\..*\\.(update|gitdir)|core\\.fsmonitor)$";

/**
 * `env` for the setup command in the run's worktree `cwd`, with each program turned off that the repository's own
 * configuration has `git submodule update` start: a `!<command>` in `submodule.<name>.update`, and `core.fsmonitor`; and
 * with each submodule's git directory where a round makes it again, whatever `submodule.<name>.gitdir` says (git 2.54).
 */
export function setupCommandEnv(cwd: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const judged = withoutFetch(judgeEnv(env));
  // It makes `git config`, and no other command, read only the file it names, as createGit says.
  delete judged.GIT_CONFIG;
  const args = ["config", "--null", "--show-scope", "--get-regexp", SETUP_PROGRAMS];
  // Status 0 at least: every git call here sets `core.fsmonitor` itself (DRIVER_CONFIG). That one, the last of the listing,
  // is nobody's configuration, so it does not count.
  const listed = outputOf(args, spawnGit(cwd, args, { env: judged })).replace(/command\0core\.fsmonitor\n\0$/, "");
  const modules = (): string => {
    const own = ["rev-parse", "--absolute-git-dir"];
    return join(outputOf(own, spawnGit(cwd, own, { env: judged })).replace(/\n$/, ""), "modules");
  };
  return withSettings(env, [...CLONED_AS_RECORDED, ...setupSettings(listed, modules)]);
}

/**
 * The program an extension of Git LFS is pinned to: it prints what it reads. By its path, since a turn may put another in
 * a directory of the PATH. Where it is not there, git-lfs fails on the empty command, and the run stops.
 */
const COPY = existsSync("/bin/cat") ? "/bin/cat" : "";

/**
 * The listing of the `.lfsconfig` that `commit` holds, in the scope git-lfs gives it: empty when it holds none git reads. A
 * file it includes is not read, which git does for a blob unless told otherwise: no commit holds that one (CORE-1602).
 */
function committedLfsConfig(cwd: string, env: NodeJS.ProcessEnv, gitArgs: readonly string[], commit: string): string {
  const args = [
    ...gitArgs,
    "config",
    "--null",
    "--show-scope",
    "--no-includes",
    "--blob",
    `${commit}:.lfsconfig`,
    "--list",
  ];
  const listed = spawnGit(cwd, args, { env: { ...env, ...NO_FETCH } });
  return listed.status === 0 ? listed.stdout : "";
}

/**
 * `env` with every filter turned off that git's configuration at `cwd` defines, but for the settings `recorded`: see
 * filterSettings. When `cwd` is a `submodule`, only those of `recorded` count that git's configuration outside it defines
 * too (outerFilters).
 * git-lfs reads its settings from a file in `scratch`, a directory of the driver's own, and nothing else (lfsConfig):
 * `git config`, which it asks for them, reads the file GIT_CONFIG names and no other, and no other git reads that variable.
 * `commit` is the one a checkout writes. The settings of lfsSettings, transportSettings and NO_LFS_DOWNLOAD are set beside
 * that file: git-lfs does not see them while it is there. They are what stops the settings that `listing` holds, and no
 * others, should a git-lfs read git's configuration after all.
 * git reads the configuration with `gitArgs` first, such as the git directory of a run's worktree.
 */
function filtersOff(
  cwd: string,
  env: NodeJS.ProcessEnv,
  scratch: string,
  recorded: Readonly<Record<string, string>> = {},
  {
    gitArgs = [],
    commit,
    submodule = false,
  }: { gitArgs?: readonly string[]; commit?: string; submodule?: boolean } = {},
): NodeJS.ProcessEnv {
  const listing = programListing(cwd, env, gitArgs);
  const run = submodule ? outerFilters(listing, recorded) : recorded;
  const off = withSettings(env, [
    ...filterSettings(listing, run),
    ...lfsSettings(listing, COPY),
    ...(commit === undefined ? [] : transportSettings(listing)),
    ...NO_LFS_DOWNLOAD,
  ]);
  // No git-lfs runs where the record has none: filterSettings turns off the one a turn sets.
  if (!Object.keys(run).some((key) => filterKey(key)?.name === LFS_NAME)) return off;
  const committed = commit === undefined ? "" : committedLfsConfig(cwd, env, gitArgs, commit);
  const text = lfsConfig(listing, committed, submodule);
  const file = join(mkdtempSync(join(scratch, "lfs-")), "config");
  writeFileSync(file, text);
  const asLfs = { ...off, GIT_CONFIG: file };
  // The question git-lfs asks: a git that answered it from any other file would give git-lfs what a turn wrote there.
  const asked = ["config", "--includes", "--null", "--name-only", "--list"];
  const keys = [...text.matchAll(/^\[(.*)\]\n\t(\w+)/gm)].map(([, section, name]) => `${section}.${name}\0`).join("");
  if (outputOf(asked, spawnGit(cwd, asked, { env: asLfs })) !== keys) {
    throw new Error("git does not read its settings from the file GIT_CONFIG names, so Git LFS would read others");
  }
  return asLfs;
}

/**
 * The text of a path git gives as `bytes`: the path itself when it is UTF-8, as every path was taken before. Otherwise
 * byteText's, so no two paths share a text, and JSON writes each byte above 0x7F as an escape, `\udce9` for 0xE9.
 */
export function pathText(bytes: Buffer): string {
  return isUtf8(bytes) ? bytes.toString("utf8") : byteText(bytes);
}

/**
 * `bytes` as text, byte by byte: each byte above 0x7F is the lone surrogate U+DC80 to U+DCFF, which no UTF-8 text
 * holds.
 */
export function byteText(bytes: Buffer): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte < 0x80 ? byte : 0xdc00 + byte);
  return text;
}

/** A byte above 0x7F that pathText kept from a path that is not UTF-8. */
const RAW_BYTE = /[\udc80-\udcff]/u;

/** The bytes of `text`, a path pathText gave or a path joined to one: what the file system and git get. */
export function pathBytes(text: string): Buffer {
  if (!RAW_BYTE.test(text)) return Buffer.from(text, "utf8");
  const parts: Buffer[] = [];
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    parts.push(RAW_BYTE.test(char) ? Buffer.of(code - 0xdc00) : Buffer.from(char, "utf8"));
  }
  return Buffer.concat(parts);
}

/**
 * `text` as a path a process is started in. Node gives a process its working directory as UTF-8: a path that holds a byte
 * that is not UTF-8 would name another directory, so it throws.
 */
export function startablePath(text: string): string {
  if (RAW_BYTE.test(text)) throw new Error(`git cannot be started in ${JSON.stringify(text)}: its path is not UTF-8`);
  return text;
}

/** The bytes readRecords reads at a time. */
const RECORD_BLOCK = 64 * 1024;

/**
 * Gives each NUL-terminated record of the file open at `fd` to `each`, in order, reading `block` bytes at a time from
 * its start: memory holds a block, the record that crosses it and what `each` keeps. A last record without its NUL is
 * given too. Each record is its own copy of the bytes, never decoded. `separator`, a byte, ends a record in place of
 * the NUL: a line feed for a listing of lines.
 */
export function readRecords(fd: number, each: (record: Buffer) => void, block = RECORD_BLOCK, separator = 0): void {
  const buffer = Buffer.alloc(block);
  let rest = Buffer.alloc(0);
  for (let position = 0; ; ) {
    const read = readSync(fd, buffer, 0, block, position);
    if (read === 0) break;
    position += read;
    const chunk = rest.length > 0 ? Buffer.concat([rest, buffer.subarray(0, read)]) : buffer.subarray(0, read);
    let start = 0;
    for (let end = chunk.indexOf(separator, start); end !== -1; end = chunk.indexOf(separator, start)) {
      // A copy: `buffer` is read into again, and `each` may keep the record.
      each(Buffer.from(chunk.subarray(start, end)));
      start = end + 1;
    }
    // A copy: `buffer` is read into again.
    rest = Buffer.from(chunk.subarray(start));
  }
  if (rest.length > 0) each(rest);
}

/** An object of `git cat-file --batch` output: its id, and its type and content, or null for both when it is missing. */
export interface BatchObject {
  id: string;
  type: string | null;
  content: Buffer | null;
}

/**
 * Gives each object of the `git cat-file --batch` output in the file open at `fd` to `each`, in order, reading `block`
 * bytes at a time from its start: a `<id> <type> <size>` line, the content and a line feed, or a `<id> missing` line.
 * Memory holds a block and the object that crosses it. Throws when the output ends inside an object.
 */
export function readObjects(fd: number, each: (object: BatchObject) => void, block = RECORD_BLOCK): void {
  const buffer = Buffer.alloc(block);
  let blocks: Buffer[] = [];
  let held = 0;
  let open: { id: string; type: string; size: number } | null = null;
  for (let position = 0; ; ) {
    const read = readSync(fd, buffer, 0, block, position);
    if (read === 0) break;
    position += read;
    // A copy: `buffer` is read into again, and `each` may keep the content.
    blocks.push(Buffer.from(buffer.subarray(0, read)));
    held += read;
    // The blocks of a content are joined once, when it is whole: joined at each block, a large one is copied each time.
    if (open !== null && held < open.size + 1) continue;
    let rest = Buffer.concat(blocks, held);
    for (;;) {
      if (open === null) {
        const line = rest.indexOf(0x0a);
        if (line === -1) break;
        const [id = "", type = "", size] = rest.toString("latin1", 0, line).split(" ");
        rest = rest.subarray(line + 1);
        if (size === undefined) {
          each({ id, type: null, content: null });
          continue;
        }
        open = { id, type, size: Number(size) };
      }
      if (rest.length < open.size + 1) break;
      each({ id: open.id, type: open.type, content: rest.subarray(0, open.size) });
      rest = rest.subarray(open.size + 1);
      open = null;
    }
    blocks = [rest];
    held = rest.length;
  }
  if (open !== null || held > 0) throw new Error("git cat-file --batch ended inside an object");
}

/**
 * Gives each path and value of the `git check-attr -z` output in the file open at `fd` to `each`, in order, reading
 * `block` bytes at a time: `<path>\0<attribute>\0<value>\0` for each, a value never left out.
 */
export function readAttributes(fd: number, each: (path: Buffer, value: Buffer) => void, block = RECORD_BLOCK): void {
  let fields: Buffer[] = [];
  readRecords(
    fd,
    (field) => {
      fields.push(field);
      if (fields.length < 3) return;
      const [path = Buffer.alloc(0), , value = Buffer.alloc(0)] = fields;
      fields = [];
      each(path, value);
    },
    block,
  );
}

/**
 * Runs git with `args` in `cwd` and gives the file open at `fd` that holds its standard output to `read`. git writes to
 * a file, not to memory, so no output is too long to read. The file's name goes before git starts where the file system
 * allows it, otherwise once git is done: nothing else can open it, and a driver killed meanwhile leaves nothing behind
 * where the name went first. Throws when git fails, with what it said.
 */
function eachOutput(cwd: string, args: readonly string[], call: GitCall, read: (fd: number) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-list-"));
  try {
    const fd = openSync(join(dir, "out"), "w+", 0o600);
    try {
      // The name goes before git starts. A file system that keeps the name of an open file, such as NFS, refuses: the
      // directory is then removed below, once the file is closed.
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Removed below.
      }
      outputOf(args, spawnGit(cwd, args, { ...call, stdout: fd }));
      read(fd);
    } finally {
      closeSync(fd);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Runs git with `args` in `cwd` and gives each record of its standard output to `each`, through a file (eachOutput):
 * each ends with a NUL, or with `separator`.
 */
function eachRecord(
  cwd: string,
  args: readonly string[],
  call: GitCall,
  each: (record: Buffer) => void,
  separator = 0,
): void {
  eachOutput(cwd, args, call, (fd) => readRecords(fd, each, RECORD_BLOCK, separator));
}

/** Runs `git cat-file --batch`, as `args`, in `cwd` and gives each object it prints to `each` (readObjects). */
function eachObject(cwd: string, args: readonly string[], call: GitCall, each: (object: BatchObject) => void): void {
  eachOutput(cwd, args, call, (fd) => readObjects(fd, each));
}

/** Runs `git check-attr -z`, as `args`, in `cwd` and gives each path and value it prints to `each` (readAttributes). */
function eachAttribute(
  cwd: string,
  args: readonly string[],
  call: GitCall,
  each: (path: Buffer, value: Buffer) => void,
): void {
  eachOutput(cwd, args, call, (fd) => readAttributes(fd, each));
}

/**
 * What a read that must fetch nothing runs with. A partial clone fetches an object it lacks from its promisor remote
 * when a read asks for it: that reaches the network, through a transport the repository's configuration names, and
 * writes to the repository. GIT_NO_LAZY_FETCH came with git 2.45.0, which still makes some fetches with it set, and the
 * fix releases 2.39.4, 2.40.2, 2.41.1, 2.42.2, 2.43.4, 2.44.1 and 2.45.1. For an older git no transport is allowed at
 * all, which every git the driver runs obeys: it starts `git fetch`, which refuses, and then says the object is missing.
 * Where the repository's configuration is read, NO_FETCH_SETTINGS goes with it: withoutFetch sets both.
 */
export const NO_FETCH = { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" } as const;

/**
 * The setting NO_FETCH needs where git reads a configuration an agent turn can write. From git 2.40, `git fetch`
 * downloads what `fetch.bundleURI` names before it asks whether a transport is allowed, and for a proxy's password that
 * runs the credential helper the configuration names. Empty, it names nothing.
 */
const NO_FETCH_SETTINGS = [["fetch.bundleURI", ""]] as const;

/** `env` for a git that fetches nothing, whatever the configuration it reads says: NO_FETCH and NO_FETCH_SETTINGS. */
export function withoutFetch(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return withSettings({ ...env, ...NO_FETCH }, NO_FETCH_SETTINGS);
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
    ...marking((judged as MarkedEnv)[MARK]),
  });
}

/** `ids`, each on a line of its own: what `git cat-file --batch` reads. */
function lines(ids: readonly string[]): Buffer {
  return Buffer.from(ids.map((id) => `${id}\n`).join(""));
}

/** The attributes that say how git converts a file. */
const CONVERTING = ["filter", "text", "eol", "crlf", "ident", "working-tree-encoding"];

const LFS_NAME = "lfs";

const LFS = Buffer.from(LFS_NAME);

const GITATTRIBUTES = Buffer.from(".gitattributes");

const SLASH_GITATTRIBUTES = Buffer.from("/.gitattributes");

const NUL = Buffer.of(0);

const DOT_GIT = Buffer.from(".git");

/** `parts`, each followed by a NUL: a list git reads with `-z --stdin`. */
function records(parts: readonly Buffer[]): Buffer {
  return Buffer.concat(parts.flatMap((part) => [part, NUL]));
}

/** The NUL-terminated records of `out`, an empty one left out. */
function split(out: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  for (let start = 0; start < out.length; ) {
    const end = out.indexOf(0, start);
    const stop = end === -1 ? out.length : end;
    if (stop > start) parts.push(out.subarray(start, stop));
    start = stop + 1;
  }
  return parts;
}

/** The bytes of `path`, as git gave them relative to `dir`, joined to `dir` and to `more`. */
function within(dir: string, path: Buffer, ...more: string[]): Buffer {
  return Buffer.concat([Buffer.from(`${dir}${sep}`), path, ...more.map((part) => Buffer.from(`${sep}${part}`))]);
}

/**
 * What lstat says of `path`, or undefined when nothing is there: no entry, or a file where a directory of the path should
 * be (ENOTDIR). Any other error, such as a directory on the path that cannot be searched, throws.
 */
export function lstatIfPresent(path: string | Buffer): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

/** Each path's stat, without following a symbolic link even in a parent directory. */
function workTreeStats(cwd: string) {
  // As git reads the work tree, nothing below a symbolic link is there, though lstat finds a file through it.
  const links = new Map<string, boolean>();
  const isBelowLink = (path: Buffer): boolean => {
    const at = path.lastIndexOf(SLASH);
    if (at === -1) return false;
    const dir = path.subarray(0, at);
    const key = dir.toString("latin1");
    const found = links.get(key) ?? (isBelowLink(dir) || lstatIfPresent(within(cwd, dir))?.isSymbolicLink() === true);
    links.set(key, found);
    return found;
  };
  return (path: Buffer): Stats | undefined => (isBelowLink(path) ? undefined : lstatIfPresent(within(cwd, path)));
}

/** The files a setup command left different from the verified checkout (CORE-1390). Neither the command's
 * index nor a second git add can tell us this: Git can reuse a cached id or clean a different file to the same blob. */
function changedSinceCheckout(cwd: string, files: SetupFiles): string[] {
  const onDiskAt = workTreeStats(cwd);
  const changed: string[] = [];
  for (const [name, { mode, size, id, lfs }] of files) {
    const path = pathBytes(name);
    const stat = onDiskAt(path);
    const at = within(cwd, path);
    // A different length already proves the change, even for a sparse file too large to read in full.
    if (
      stat === undefined ||
      stat.size !== size ||
      (mode !== "120000" && ((stat.mode & 0o100) !== 0) !== (mode === "100755"))
    ) {
      changed.push(name);
      continue;
    }
    const same =
      lfs === undefined ? blobIdAt(at, mode, id.length, stat) === id : stat.isFile() && holdsContent(at, lfs);
    if (!same) changed.push(name);
  }
  return changed;
}

/** True when the system finds the same directory at `path` and at `other`, neither path changed first. */
function isSamePlace(path: string, other: string): boolean {
  try {
    return realpathSync.native(path) === realpathSync.native(other);
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

/**
 * The real path of `path`, its symbolic links resolved, or undefined when nothing is there: no entry, or a file where a
 * directory of the path should be (ENOTDIR). Any other error, such as a directory above it that cannot be searched,
 * throws.
 */
export function realpathIfPresent(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

/**
 * True when a directory is at `path`, itself and not through a symbolic link: a link is a file of its own. False when
 * nothing is there, or a file is where a directory of the path should be.
 */
function isDirectory(path: Buffer): boolean {
  return lstatIfPresent(path)?.isDirectory() ?? false;
}

/** The symbolic links placeOf follows at most, as many as Linux follows in one path. A loop of links ends there. */
const MAX_LINKS = 40;

/**
 * Where `path` is: the symbolic links of the directories above it resolved, as far up as they exist, and its last
 * component kept as it is, so a symbolic link at `path` itself is never followed. A symbolic link above it whose target
 * is gone is followed all the same, to at most MAX_LINKS links, as to a disk that is not mounted. git records a new
 * worktree's path this way, so a run's record is found whether its directory, and the directories above it, are still
 * there or not.
 */
export function placeOf(path: string): string {
  const absolute = resolve(path);
  const below = [basename(absolute)];
  let dir = dirname(absolute);
  for (let links = 0; ; ) {
    try {
      return join(realpathSync(dir), ...below);
    } catch {
      // Not there, or not readable: a symbolic link is followed, and otherwise the directory above is tried.
    }
    const target = links < MAX_LINKS ? linkAt(dir) : null;
    if (target !== null) {
      links += 1;
      dir = resolve(dirname(dir), target);
      continue;
    }
    const parent = dirname(dir);
    if (parent === dir) return absolute;
    below.unshift(basename(dir));
    dir = parent;
  }
}

/**
 * The directories whose entries decide what the absolute `path` leads to: the one that holds each symbolic link on the
 * way, also one that a link leads to, and each a `..` leaves, then where `path` ends. Each has its own links resolved.
 * Null when the way has more than MAX_LINKS links, such as a loop.
 */
function directoriesOnWay(path: string): string[] | null {
  const found: string[] = [];
  const left = path.split(sep);
  let at: string = sep;
  let links = 0;
  for (let name = left.shift(); name !== undefined; name = left.shift()) {
    if (name === "" || name === ".") continue;
    if (name === "..") {
      found.push(at);
      at = dirname(at);
      continue;
    }
    const target = linkAt(join(at, name));
    if (target === null) {
      at = join(at, name);
      continue;
    }
    links += 1;
    if (links > MAX_LINKS) return null;
    found.push(at);
    left.unshift(...target.split(sep));
    if (isAbsolute(target)) at = sep;
  }
  return [...found, at];
}

/** What the symbolic link at `path` names, or null when `path` is not one or cannot be read. */
function linkAt(path: string): string | null {
  try {
    return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : null;
  } catch {
    return null;
  }
}

/** True when anything is at `path`, a symbolic link whose target is gone included. */
function there(path: string | Buffer): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * The path inside `cwd` that removing `target` removes (directory symbolic links resolved), relative to `cwd` with
 * forward slashes, or null when `target` is absolute, escapes `cwd`, is absent or names a directory. A directory on the
 * way to it that cannot be searched throws: whether `target` is there cannot be told.
 */
function removablePathInWorktree(cwd: string, target: string): string | null {
  if (isAbsolute(target)) return null;
  const full = join(cwd, target);
  const root = realpathIfPresent(cwd);
  const dir = realpathIfPresent(dirname(full));
  if (root === undefined || dir === undefined) return null;
  const inside = relative(root, dir);
  // Outside only when the first component is `..`: a directory named `..cache` is inside.
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return null;
  const resolved = join(dir, basename(full));
  const stat = lstatIfPresent(resolved);
  if (stat === undefined || stat.isDirectory()) return null;
  return relative(root, resolved).split(sep).join("/");
}

/**
 * The id of the files and symbolic links at `path` and under it, as `files:` and a hash of each one's path relative to
 * `path` and its permission bits and content, or its target for a link, which is not followed; null when there is none.
 * A path that is not a directory is hashed as one entry. The permission bits count: a file a turn only made executable
 * runs otherwise in the gate. `path` is as pathText gives it; each name and link target is read and hashed as its bytes,
 * so a name that is not UTF-8 is that file, and a UTF-8 one gives the id it gave as text. A file `.git` right in `path`,
 * which names a git directory and is no file of the project, is left out.
 */
function filesId(path: string): string | null {
  const entries: Buffer[] = [];
  const walk = (full: Buffer, relativePath: Buffer): void => {
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (stat === undefined || (relativePath.equals(DOT_GIT) && stat.isFile())) return;
    if (stat.isDirectory()) {
      // In the order of the names as text, which is the order they had when they were read as text.
      const names = readdirSync(full, { encoding: "buffer" })
        .map((name) => ({ name, text: pathText(name) }))
        .sort((a, b) => (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
      for (const { name } of names)
        walk(
          Buffer.concat([full, Buffer.from(sep), name]),
          relativePath.length === 0 ? name : Buffer.concat([relativePath, Buffer.from("/"), name]),
        );
    } else if (stat.isSymbolicLink()) {
      entries.push(Buffer.concat([relativePath, Buffer.from("\0l:"), readlinkSync(full, { encoding: "buffer" })]));
    } else if (stat.isFile()) {
      const content = createHash("sha1").update(readFileSync(full)).digest("hex");
      entries.push(Buffer.concat([relativePath, Buffer.from(`\0f:${(stat.mode & 0o777).toString(8)}:${content}`)]));
    } else {
      entries.push(Buffer.concat([relativePath, Buffer.from("\0o")]));
    }
  };
  walk(pathBytes(path), Buffer.alloc(0));
  if (entries.length === 0) return null;
  return `files:${createHash("sha1").update(records(entries).subarray(0, -1)).digest("hex")}`;
}

/** The hash `leftOutId` gives when every file is there. */
const NOTHING_LEFT_OUT = createHash("sha1").digest("hex");

/** What the id of a submodule ends with whose git directory is not the run's (`notCheckedOut`). */
const ELSEWHERE = "elsewhere";

/** What `before`, an answer of `notCheckedOut`, has for the submodule `name` after its commit; empty for none. */
function marksOf(before: Readonly<Record<string, string>>, name: string): string[] {
  return Object.hasOwn(before, name) ? (before[name]?.split(" ").slice(1) ?? []) : [];
}

/** True when `before`, an answer of `notCheckedOut`, has the submodule `name` as checked out, with files left out. */
function wasSparse(before: Readonly<Record<string, string>>, name: string): boolean {
  return marksOf(before, name).some((mark) => mark !== ELSEWHERE);
}

/**
 * The commit `before`, an answer of `notCheckedOut`, has for the submodule `name` when that was not checked out at all;
 * undefined for any other: `before` then names those of its own submodules that were not checked out.
 */
function commitNotCheckedOut(before: Readonly<Record<string, string>>, name: string): string | undefined {
  return Object.hasOwn(before, name) && marksOf(before, name).length === 0 ? before[name] : undefined;
}

/** The bytes hashFileAt reads at a time. */
const HASH_BLOCK = 64 * 1024;

/** The hash of an object id `length` hexadecimal digits long: SHA-1 for 40, SHA-256 for 64. */
function idHash(length: number): "sha1" | "sha256" {
  return length === 64 ? "sha256" : "sha1";
}

/** The hash that gives a blob of `size` bytes the id `id`, before its content. */
function blobHash(id: string, size: number): Hash {
  return createHash(idHash(id.length)).update(`blob ${size}\0`);
}

/** The error of the object `id`, whose content is not what its id names. */
function notItsId(id: string): NotItsIdError {
  return new NotItsIdError(`git's object ${id} does not hold what its id names`);
}

/** Throws, naming it, when `content`, which git gave for the blob `id`, is not what that id names. */
function checkBlob(id: string, content: Buffer): void {
  if (blobHash(id, content.length).update(content).digest("hex") !== id) throw notItsId(id);
}

/**
 * The size of the blob `id` as git gives it in `cwd`, its content written to a file and hashed a block at a time, so that
 * none is too large to check. Throws, naming it, when the content is not what the id names.
 */
function checkedSize(cwd: string, id: string, call: GitCall): number {
  let held: { size: number; digest: string } | null = null;
  eachOutput(cwd, ["cat-file", "blob", id], call, (fd) => {
    held = hashOpenFile(fd, (size) => blobHash(id, size));
  });
  const { size, digest } = held ?? { size: 0, digest: "" };
  if (digest !== id) throw notItsId(id);
  return size;
}

/**
 * Hashes into `hash` the content of the regular file at `path`, a symbolic link at `path` itself not followed, and
 * returns its size; null when it is not a regular file, or its size changed while it was read. Opened without blocking,
 * so a FIFO put in its place cannot hold the driver.
 */
function hashFileAt(path: Buffer, hash: (size: number) => Hash): { size: number; digest: string } | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    // A symbolic link (ELOOP), or what cannot be opened: not the regular file the commit holds.
    return null;
  }
  try {
    return hashOpenFile(fd, hash);
  } finally {
    closeSync(fd);
  }
}

/** The same of the file open at `fd`, from its start. */
function hashOpenFile(fd: number, hash: (size: number) => Hash): { size: number; digest: string } | null {
  const stat = fstatSync(fd);
  if (!stat.isFile()) return null;
  const hashing = hash(stat.size);
  const buffer = Buffer.alloc(HASH_BLOCK);
  let read = 0;
  for (let got = readSync(fd, buffer, 0, HASH_BLOCK, 0); got > 0; got = readSync(fd, buffer, 0, HASH_BLOCK, read)) {
    hashing.update(buffer.subarray(0, got));
    read += got;
  }
  return read === stat.size ? { size: read, digest: hashing.digest("hex") } : null;
}

/**
 * The id git gives as a blob what is at `path`, for an entry of the tree whose mode is `mode` and whose id is
 * `idLength` hexadecimal digits long: a symbolic link's target for `120000`, the content of a regular file for any
 * other mode. null when nothing is there; the empty string, which no id equals, when what is there is not of that type.
 * A symbolic link at `path` is never followed.
 */
export function blobIdOnDisk(path: Buffer, mode: string, idLength: number): string | null {
  const stat = lstatIfPresent(path);
  return stat === undefined ? null : blobIdAt(path, mode, idLength, stat);
}

/** As blobIdOnDisk for a path whose stat we already read to check its executable bit. */
function blobIdAt(path: Buffer, mode: string, idLength: number, stat: Stats): string {
  const blob = (size: number): Hash => createHash(idHash(idLength)).update(`blob ${size}\0`);
  if (mode === "120000") {
    if (!stat.isSymbolicLink()) return "";
    const target = readlinkSync(path, { encoding: "buffer" });
    return blob(target.length).update(target).digest("hex");
  }
  if (!stat.isFile()) return "";
  return hashFileAt(path, blob)?.digest ?? "";
}

/** What a Git LFS pointer names: the SHA-256 of the content, and its size in bytes. */
export interface LfsPointer {
  oid: string;
  size: number;
}

/** The directory of git-crypt's keys, in a git directory. */
const GIT_CRYPT_DIR = "git-crypt";

/** What `git check-attr` prints for the attribute `filter` of a file that has none. */
const NO_FILTER: ReadonlySet<string> = new Set(["unspecified", "set", "unset"]);

/** True for the path of a `.gitattributes` file. */
function isAttributesFile(path: Buffer): boolean {
  return path.equals(GITATTRIBUTES) || path.subarray(-GITATTRIBUTES.length - 1).equals(SLASH_GITATTRIBUTES);
}

/** The most bytes a Git LFS pointer file holds. */
const LFS_POINTER_MAX = 1024;

/** A Git LFS pointer of the v1 spec, with no extension: its three lines, each with its keys' one spelling. */
const LFS_POINTER =
  /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:([0-9a-f]{64})\nsize (0|[1-9][0-9]*)\n$/;

/**
 * What `bytes` name when they are a Git LFS pointer of the v1 spec
 * (https://github.com/git-lfs/git-lfs/blob/main/docs/spec.md): at most 1024 bytes, lines that end with a line feed
 * alone, `version`, `oid` with a SHA-256 in lowercase and `size`, in that order. Anything else is null: an extension, a
 * key of its own, another order, a carriage return or an uppercase digit.
 */
export function lfsPointer(bytes: Buffer): LfsPointer | null {
  if (bytes.length > LFS_POINTER_MAX) return null;
  const match = bytes.toString("latin1").match(LFS_POINTER);
  if (match === null) return null;
  const size = Number(match[2]);
  return Number.isSafeInteger(size) ? { oid: match[1] ?? "", size } : null;
}

/**
 * True when the regular file at `path`, a symbolic link there not followed, holds the content `content` names: its size
 * and its SHA-256.
 */
function holdsContent(path: Buffer, content: LfsPointer): boolean {
  const held = hashFileAt(path, () => createHash("sha256"));
  return held !== null && held.size === content.size && held.digest === content.oid;
}

/** What every pointer git-lfs takes holds, in the first LFS_POINTER_MAX bytes, whatever else its form is. */
const LFS_OBJECT_NAME = /oid sha256:[0-9A-Za-z]{64}/;

/** True when the regular file at `path` may be a pointer to git-lfs, which takes more than lfsPointer does. */
function namesLfsObject(path: Buffer): boolean {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const start = Buffer.alloc(LFS_POINTER_MAX);
    return LFS_OBJECT_NAME.test(start.toString("latin1", 0, readSync(fd, start, 0, LFS_POINTER_MAX, 0)));
  } finally {
    closeSync(fd);
  }
}

/** The paths a message names at most: the rest are counted. */
const NAMED_AT_MOST = 10;

/** `paths`, as pathText gives them, as a message names them, and the pronoun for them. */
function namedPaths(paths: readonly string[]): { list: string; them: string } {
  const named = paths.slice(0, NAMED_AT_MOST).map((path) => JSON.stringify(path));
  const more = paths.length - named.length;
  return {
    list: more > 0 ? `${named.join(", ")} and ${more} more` : named.join(", "),
    them: paths.length === 1 ? "it" : "them",
  };
}

/** The message of a checkout that wrote `paths`, as pathText gives them, otherwise than the commit holds them. */
export function notAsCommittedMessage(paths: readonly string[]): string {
  const { list, them } = namedPaths(paths);
  return (
    `git wrote ${list} otherwise than the commit holds ${them}: a filter, an attribute or a setting in the ` +
    `repository's git directory or in git's configuration converts ${them}, or takes ${them} out of Git LFS, and a clone ` +
    "of the commit would not. An attribute the project needs goes in a .gitattributes the commit holds"
  );
}

/** Two paths the file system takes for one: that of a file, or of a directory it is in, and what is there instead. */
export type TakenForOne = readonly [path: string, other: string];

/**
 * The message of a checkout that left files of the commit off the disk because the file system takes two of its paths for
 * one: `pairs` gives, for each file that is not on disk as the commit holds it, the two (CORE-1372). Two that differ only
 * in Unicode form look the same, so their characters are shown as escapes.
 */
export function takenForOneMessage(pairs: ReadonlyMap<string, TakenForOne>): string {
  const { list, them } = namedPaths([...pairs.keys()]);
  const [[path, other] = ["", ""]] = pairs.values();
  const show = path.normalize() === other.normalize() ? shownInAscii : JSON.stringify;
  const pair = `${show(path)} and ${show(other)}`;
  const taken = pairs.size === 1 ? `${pair} for one path` : `two paths of the commit for one, such as ${pair}`;
  return (
    `git wrote ${list} otherwise than the commit holds ${them}: the file system takes ${taken}, and holds only one of ` +
    "the two. Rename one, or run on a file system that tells them apart, as Linux's do"
  );
}

/**
 * The messages of a checkout that wrote `converted` otherwise than the commit holds them, those of `folded` because the
 * file system takes two paths for one. `remedy` goes after the message of the others.
 */
function writtenOtherwiseMessages({ converted, folded }: Otherwise, remedy = ""): string[] {
  const others = converted.filter((path) => !folded.has(path));
  return [
    ...(others.length > 0 ? [`${notAsCommittedMessage(others)}${remedy}`] : []),
    ...(folded.size > 0 ? [takenForOneMessage(folded)] : []),
  ];
}

/** The message of a commit that holds `paths`, which the run changed or added and git-crypt encrypts, not as it must. */
function editedMessage(paths: readonly string[]): string {
  const { list, them } = namedPaths(paths);
  return (
    `the run changed ${list}, which git-crypt encrypts, and what the commit holds cannot be shown to be what the gate ` +
    `would run: the commit must hold ${them} encrypted, with the key the run started with`
  );
}

/**
 * Why a run cannot start from a base whose files `paths` the filters `filters`, which its own `.gitattributes` name,
 * convert: a round runs no filter but Git LFS and git-crypt (knownFilters).
 */
export function unknownFilterMessage(paths: readonly string[], filters: readonly string[]): string {
  const { list } = namedPaths(paths);
  const named = [...new Set(filters)].sort();
  return (
    `git wrote ${list} with the ${named.length === 1 ? "filter" : "filters"} ${named.join(", ")}: a run takes only what ` +
    "Git LFS and git-crypt convert, as git lfs install and git-crypt unlock set them up, since an agent turn could change " +
    "what another filter runs. As things are, a run cannot start from this base"
  );
}

/**
 * Why a run cannot start from a base that keeps files in Git LFS while git's configuration sets the extensions `names` of
 * it: no round runs their programs (lfsConfig).
 */
export function lfsExtensionMessage(names: readonly string[]): string {
  const many = names.length > 1;
  return (
    `git's configuration sets the Git LFS ${many ? "extensions" : "extension"} ${names.join(", ")}: a run does not run ` +
    `${many ? "their programs" : "its program"}, since an agent turn could change what it runs. Remove ` +
    `${many ? "them" : "it"} from the configuration and run again. A project that needs ${many ? "them" : "it"} cannot run`
  );
}

/** What git-lfs says of an object it cannot get, in English whatever the language git speaks: with no server, that is all. */
const LFS_OBJECT_MISSING = "Error downloading object: ";

/** What the error of a round's checkout says too then, in its `cause` also, which a stop shows. */
const NOT_DOWNLOADED =
  "a round downloads no Git LFS object: the repository, or the submodule, has to hold it by then. In the repository, " +
  "git lfs fetch --all before a new run gets those its commits name and your server has. docs/LIMITS.md lists when one " +
  "is missing";

/** Runs a checkout of a round, whose git-lfs downloads nothing (lfsConfig). */
function checkOut(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): void {
  try {
    outputOf(args, spawnGit(cwd, args, { env }));
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes(LFS_OBJECT_MISSING)) throw error;
    throw new Error(`${error.message}\n${NOT_DOWNLOADED}`, { cause: `${error.cause}; ${NOT_DOWNLOADED}` });
  }
}

/**
 * The files of `commit`, each by its path as latin1, that git gives to git-lfs when it writes them at `cwd`, started with
 * `args` and `env`, whose index is one of this call alone. Asked before that checkout: what it writes, or what git-lfs
 * removes, can change what git then says of the attributes (CORE-1602). As a checkout does, git takes the `.gitattributes`
 * from the index, so one that is itself in Git LFS counts as the commit holds it, a pointer. None when a link leads to the
 * attributes file of the git directory: git follows it, and what it leads to can be there, or gone, once the checkout has
 * written its first file, so what git says before holds for no file.
 */
function inLfsAtCheckout(cwd: string, env: NodeJS.ProcessEnv, args: readonly string[], commit: string): Set<string> {
  const place = [...args, "rev-parse", "--git-path", "info/attributes"];
  const file = pathFrom(cwd, outputOf(place, spawnGit(cwd, place, { env })).replace(/\n$/, ""));
  if ([dirname(file), file].some((at) => lstatIfPresent(at)?.isSymbolicLink() === true)) return new Set();
  checkOut(cwd, env, ...args, "read-tree", "--no-recurse-submodules", commit);
  const paths: Buffer[] = [];
  eachRecord(cwd, [...args, "ls-tree", "-r", "-z", "--name-only", "--full-tree", commit], { env }, (path) => {
    paths.push(path);
  });
  const given = new Set<string>();
  const asked = [...args, "check-attr", "--cached", "-z", "--stdin", "filter"];
  eachAttribute(cwd, asked, { env, input: records(paths) }, (path, filter) => {
    if (filter.toString("latin1") === LFS_NAME) given.add(path.toString("latin1"));
  });
  return given;
}

/** Why a run cannot start from a base whose files `paths` git would record otherwise once checked out (CORE-1370). */
export function recordedOtherwiseMessage(paths: readonly string[]): string {
  const { list, them } = namedPaths(paths);
  return (
    `git would record ${list} otherwise than the base holds ${them} once checked out: an attribute, a ` +
    `filter or a setting converts ${them}, and the base was committed without that. Run git add --renormalize :/ in ` +
    "the checkout, after git sparse-checkout disable if it is a sparse one, commit the result, also where HEAD is " +
    "detached, as on a release tag, and run again. Where a filter does it and the base has to stay as it is, take the " +
    "filter out of git's configuration for the run"
  );
}

/**
 * Why a run cannot start from a base that holds `paths` in plaintext under the git-crypt filters `filters` (CORE-1616). It
 * has them encrypted first: `git-crypt unlock` refuses a checkout where git shows a change, as it can for them until then.
 */
function plainSecretMessage(paths: readonly string[], filters: readonly string[]): string {
  const { list, them } = namedPaths(paths);
  return (
    `the base holds ${list} in plaintext, and git would encrypt ${them} with the filter ` +
    `${[...new Set(filters)].sort().join(", ")} at the run's first commit, though no turn changed ${them}. A run takes ` +
    "git-crypt only as git-crypt unlock sets it up, with its program outside the repository, and named in a " +
    ".gitattributes the base holds. Run git add --renormalize :/ in the checkout and commit the result, then set it up " +
    "so and run again, or take that filter out of git's configuration for the run"
  );
}

/**
 * True for a regular file at `path` that git-crypt did not encrypt, an empty one too: git-crypt 0.8.0 encrypts it as any
 * other. Opened without blocking, as in hashFileAt.
 */
function isPlainFile(path: Buffer): boolean {
  if (lstatIfPresent(path)?.isFile() !== true) return false;
  const start = Buffer.alloc(GIT_CRYPT_HEADER.length);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const read = readSync(fd, start, 0, start.length, 0);
    return !start.subarray(0, read).equals(GIT_CRYPT_HEADER);
  } finally {
    closeSync(fd);
  }
}

/** Why a turn is not committed that staged the file `path` otherwise than its clean filter leaves it, and left it off the disk. */
function leftOutMessage(path: string): string {
  return (
    `the turn staged ${JSON.stringify(path)} otherwise than its clean filter leaves it, and left it off the disk, marked ` +
    "skip-worktree, so nothing shows what the commit should hold"
  );
}

/** Why a turn is not committed whose file `path` git would clean by `rules`, a `.gitattributes` that the commit does not hold. */
function hiddenRulesMessage(path: string, rules: string): string {
  return (
    `${JSON.stringify(rules)}, which git ignores, takes ${JSON.stringify(path)} from the clean filter that the commit's own ` +
    ".gitattributes give it"
  );
}

/** Why a run cannot start from a base git checked out with other trees than its own, which put `paths` there (CORE-1535). */
function otherTreesMessage(paths: readonly string[]): string {
  const { list, them } = namedPaths(paths);
  return (
    `git reads a tree of the base in this repository whose content is not its id's, and checked ${list} out otherwise ` +
    `than the base holds ${them}`
  );
}

/** Why a run cannot start from a base whose files `paths` git wrote from other objects than the base's (CORE-1535). */
function otherObjectMessage(paths: readonly string[]): string {
  const { list, them } = namedPaths(paths);
  return `git reads an object in this repository whose content is not its id's, and wrote ${list} otherwise than the base holds ${them}`;
}

/** The files that a checkout wrote otherwise than the commit holds them, as pathText gives them. */
interface Otherwise {
  /** All of them, in order. */
  converted: string[];
  /**
   * Those that are not on disk because the file system takes another path of the commit, whose file is there, for theirs
   * or for that of a directory they are in, each with the two. One that is not there at all is not in `converted`.
   */
  folded: Map<string, TakenForOne>;
}

/** What readBack found: the files that are not the commit's, and what it recorded of those a filter converts. */
interface ReadBack extends Otherwise {
  /** With `record`, the filter the commit's own `.gitattributes` give each file that has one, by its path. */
  filters: Map<string, string>;
  /** Those the run changed that git-crypt encrypts, and that cannot be judged, in order. */
  edited: string[];
  /** With `record`, each file of the commit that a filter of its own `.gitattributes` converts. */
  files: Record<string, ConvertedFile>;
}

/**
 * The command that puts a run's branch back from its squash `commit` to the run's last commit `tip`, and only from there: for a
 * person to run in the repository when the driver could not. It needs no quoting: the name is branchName's, the others are ids.
 */
export function putBackCommand({
  branch,
  tip,
  commit,
}: Pick<SquashRequest, "branch" | "tip"> & { commit: string }): string {
  return `git update-ref --no-deref refs/heads/${branch} ${tip} ${commit}`;
}

interface CreateGit {
  fetches?: boolean;
  copyLimitMs?: number;
  filtersLimitMs?: number;
  squashLookLimitMs?: number;
  /** What each git here starts with, so that what it leaves running can be told (left-running.ts). */
  mark?: Mark;
  /** Receives what is said of the processes that the gits of a turn's commit left running. */
  say?: (text: string) => void;
}

/**
 * The git of a run, in the environment `inherited`. It fetches nothing: an object the repository lacks is an error, or is
 * named as missing. A fetch would start the transport the repository's configuration names, a program an agent turn can
 * choose, while the driver reads the work tree between two steps (CORE-1381). No partial clone is needed for it: a turn
 * can name a promisor remote, and an object nothing holds.
 *
 * With `fetches`, git fetches what a partial clone lacks, as it does for a person. Only `run` asks for it, to read the
 * base and make the worktree, before the first agent turn of that run: from then on every file of the base is there.
 *
 * `copyLimitMs` is the most a copy of a submodule's objects may take: CHECK_TIMEOUT_MS, the limit of every other copy.
 * `filtersLimitMs` is the most one git may take that is `supervised`: FILTERS_TIMEOUT_MS. `squashLookLimitMs` is the most each
 * git of the look after the squash may take: SQUASH_LOOK_TIMEOUT_MS.
 */
export function createGit(
  inherited: NodeJS.ProcessEnv,
  {
    fetches = false,
    copyLimitMs = CHECK_TIMEOUT_MS,
    filtersLimitMs = FILTERS_TIMEOUT_MS,
    squashLookLimitMs = SQUASH_LOOK_TIMEOUT_MS,
    mark,
    say = () => {},
  }: CreateGit = {},
): Git {
  // Every git call below runs with this environment, or one built from it. GIT_GLOB_PATHSPECS or GIT_ICASE_PATHSPECS
  // would make git refuse `--literal-pathspecs`, and GIT_LITERAL_PATHSPECS would turn a pathspec's magic off.
  const judged = judgeEnv(inherited);
  const env = fetches ? judged : withoutFetch(judged);
  // GIT_CONFIG makes `git config`, and no other command, read only the file it names: hooksOff would miss the hooks.
  delete env.GIT_CONFIG;
  Object.assign(env, marking(mark));
  const git = (cwd: string, ...args: string[]): string => outputOf(args, spawnGit(cwd, args, { env })).trim();
  /**
   * `env` for gits that may start a recorded filter, or that read a `.gitattributes` or a `.gitignore` of the run's work
   * tree: each runs under SUPERVISOR, for `what` they do. Not for runGit, which has a limit and a hold on the signals.
   * Those that look what moved at the squash, and that put the branch back, run so too, with limits of their own.
   */
  const supervised = (
    env: NodeJS.ProcessEnv,
    what: string,
    { limitMs = filtersLimitMs, writes }: { limitMs?: number; writes?: true } = {},
  ): NodeJS.ProcessEnv => {
    const beside: MarkedEnv = { ...env, [SUPERVISED]: { what, limitMs, writes } };
    return beside;
  };
  /** The git that sets or clears one of these marks for each of `paths`. */
  const flagging = (flag: string, paths: readonly Buffer[]): StagingCall => ({
    args: ["update-index", flag, "-z", "--stdin"],
    input: records(paths),
  });
  /**
   * The files of the index of the work tree at `cwd` whose name on disk is another in letter case or Unicode form alone:
   * `from`, the one the index has, and `to`, one of `unlisted`, what UNLISTED lists there. The file system says whether it
   * finds one file by both, by the entry: where they are two files, as on Linux, there is none.
   */
  const namedOtherwise = (cwd: string, env: NodeJS.ProcessEnv, unlisted: readonly Buffer[]): NamedOtherwise => {
    const onDisk = new Map(unlisted.map(pathText).map((path) => [foldedPath(path), path]));
    const found: NamedOtherwise = { files: [], others: [], submodules: [] };
    if (onDisk.size === 0) return found;
    eachRecord(cwd, ["ls-files", "--stage", "-z"], { env }, (entry) => {
      const tab = entry.indexOf(0x09);
      const [mode = "", id = "", stage] = entry.subarray(0, tab).toString("latin1").split(" ");
      const path = pathText(entry.subarray(tab + 1));
      const to = onDisk.get(foldedPath(path));
      if (mode === "160000") found.submodules.push(path);
      else if (stage === "0" && to !== undefined && isOneFile(cwd, path, to)) found.files.push({ path, mode, id, to });
      else if (stage === "0") found.others.push({ path, mode, id });
    });
    return found;
  };
  /** The records `git update-index --index-info` takes to give each file that renamesOnDisk gives the name it has on disk. */
  const renamedOnDisk = (
    cwd: string,
    named: NamedOtherwise,
    held: ReadonlySet<string>,
    known: ReadonlySet<string>,
  ): Buffer[] => {
    const renamed = renamesOnDisk(named, held, known, (path, listed) => isOneFile(cwd, path, listed));
    return renamed.flatMap(({ path, to, mode, id }) => [
      indexRecord(path, "0", "0".repeat(id.length)),
      indexRecord(to, mode, id),
    ]);
  };
  /**
   * `env` for the gits that stage the work tree at `cwd`, which on macOS read the names there with a decomposed (NFD) one of
   * the index as it is (CORE-1601). git composes the characters of the names it reads on disk there, so a file the index holds
   * under such a name, as a base committed on Linux can, is another file to it, one it does not track. Only when there is
   * one: a file system that decomposes each name itself, as HFS+ does, would have a composed one of the index count as another
   * file.
   */
  const formsAsFound = (cwd: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
    if (process.platform !== "darwin") return env;
    let decomposed = false;
    eachRecord(cwd, ["ls-files", "-z"], { env }, (path) => {
      if (!decomposed && path.some((byte) => byte > 0x7f)) {
        const name = path.toString("utf8");
        decomposed = name !== unicodePath(name);
      }
    });
    return decomposed ? withSettings(env, [["core.precomposeunicode", "false"]]) : env;
  };
  /**
   * `env`, what formsAsFound gives, for the gits that stage the work tree at `cwd`, whose files not in the index `unlisted`
   * gives. With `core.ignoreCase` on, as `git init` sets it there, when the file system finds a file of the index by another
   * name on disk: with it off, `git add` would add the file by that name too. Only then, since that setting also says which
   * files a pattern of `.gitignore` or `.gitattributes` matches, and a person can have turned it off for that.
   */
  const casesAsFound = (cwd: string, env: NodeJS.ProcessEnv, unlisted: () => readonly Buffer[]): NodeJS.ProcessEnv => {
    if (process.platform !== "darwin" || tellsLetterCaseApart(cwd)) return env;
    const setting = spawnGit(cwd, ["config", "--type=bool", "--get", "core.ignoreCase"], { env });
    if (setting.stdout.trim() === "true" || namedOtherwise(cwd, env, unlisted()).files.length === 0) return env;
    return withSettings(env, [["core.ignoreCase", "true"]]);
  };
  /**
   * `env` for the gits that stage the work tree at `cwd` as it is: formsAsFound, then casesAsFound. The one git here that
   * reads a `.gitignore` there is `supervised`, for `what` they do.
   */
  const namesAsFound = (cwd: string, env: NodeJS.ProcessEnv, what: string): NodeJS.ProcessEnv => {
    const named = formsAsFound(cwd, env);
    return casesAsFound(cwd, named, () => unlistedAt(cwd, supervised(named, what)));
  };
  /** What UNLISTED lists at `cwd`, through a file: it can be as long as what a setup command left there (CORE-1239). */
  const unlistedAt = (cwd: string, env: NodeJS.ProcessEnv, timeout = filtersLimitMs): Buffer[] => {
    const found: Buffer[] = [];
    eachRecord(cwd, UNLISTED, { env, timeout }, (path) => void found.push(path));
    return found;
  };
  /** The gits that clear the marks by which git reads no change of a file there. Gives the submodules the index records. */
  function* unmarking(cwd: string, env: NodeJS.ProcessEnv): Generator<StagingCall, Buffer[], void> {
    // A file marked assume-unchanged, or skip-worktree and present on disk, would keep the index's old contents: the
    // marks are cleared. A skip-worktree file absent from a sparse checkout stays as it is.
    // git applies one of these marks' options per call, so each mark is cleared on its own.
    // A lowercase `s` is both marks at once and goes in both lists. Each path stays as git's bytes, for the file system
    // and for git again: a path that is not UTF-8 is that path, not another.
    const assumed: Buffer[] = [];
    const skipped: Buffer[] = [];
    const submodules: Buffer[] = [];
    // Each entry is `<tag> <mode> <id> <stage>\t<path>`.
    eachRecord(cwd, ["ls-files", "-v", "--stage", "-z"], { env }, (entry) => {
      const tab = entry.indexOf(0x09);
      if (tab === -1) return;
      const tag = String.fromCharCode(entry[0] ?? 0);
      const path = entry.subarray(tab + 1);
      if (entry.subarray(2, 9).toString("latin1") === "160000 ") submodules.push(path);
      if (/^[a-z]$/.test(tag)) assumed.push(path);
      // Whatever is there, a link that leads nowhere too: git would leave what the index holds in its place (CORE-1604).
      // One in a directory that cannot be searched is not there for git either.
      if (/^[sS]$/.test(tag) && there(within(cwd, path))) skipped.push(path);
    });
    if (assumed.length > 0) yield flagging("--no-assume-unchanged", assumed);
    if (skipped.length > 0) yield flagging("--no-skip-worktree", skipped);
    return submodules;
  }
  /**
   * The gits that stage every change in the work tree at `cwd` into the index that `env` names, untracked files included,
   * each to be run before the next is asked for. `tree` stages into a copy of the index and a turn's commit into the index
   * itself, the same way, so the commit holds what the gate saw: stageAll runs them for the first, and runGit for the
   * second. Each that reads the files, and so may start a filter, is given here; those that only read the index and the
   * configuration run at once. The files of `hidden`, which that index holds, are not read, and marked assume-unchanged
   * there.
   */
  function* staging(
    cwd: string,
    env: NodeJS.ProcessEnv,
    hidden: readonly Buffer[] = [],
  ): Generator<StagingCall, void, void> {
    const submodules = yield* unmarking(cwd, env);
    if (hidden.length > 0) yield flagging("--assume-unchanged", hidden);
    // In a sparse checkout, `git add --all` passes over files outside the sparse definition even when present;
    // `--sparse` reads them, and the files still marked skip-worktree stay as indexed. Git before 2.34 does not know
    // `--sparse` and fails, so a sparse checkout there stops the run rather than going unchecked.
    // From git's own configuration, not from the file that is there for git-lfs (filtersOff).
    const own = { env: { ...env, GIT_CONFIG: undefined } };
    const sparse = spawnGit(cwd, ["config", "--type=bool", "--get", "core.sparseCheckout"], own);
    const add = sparse.stdout.trim() === "true" ? ["add", "--sparse", "--all"] : ["add", "--all"];
    // `git add --all` starts a `git status` in each submodule that is checked out, which runs the filters of the
    // submodule's own configuration, and an agent turn can write that (CORE-1393). So those the index records are left
    // out here, and staged below.
    if (submodules.length === 0) yield { args: add };
    else {
      const others = submodules.map((path) => Buffer.concat([Buffer.from(":(top,exclude,literal)"), path]));
      yield { args: [...add, "--pathspec-from-file=-", "--pathspec-file-nul"], input: records(others) };
    }
    // From git 2.54, `git add --all` passes over a submodule that .gitmodules sets to `ignore = all`, whatever commit it
    // is at (CORE-1278): only `--force` with its path stages it. So what still differs from the index, each submodule
    // left out above that moved too, is staged by name, whatever setting hid it: git then compares its HEAD alone, and
    // starts nothing in it. `dirty`, given here, goes before every such setting: a submodule differs when its HEAD is
    // at another commit than the index records, and never for its files, which no commit here holds.
    // Only a submodule, or what took the place of one: another file differs by now when a filter wrote it meanwhile, and
    // that is no turn's change (CORE-1613).
    const passedOver: Buffer[] = [];
    let entry = "";
    // Each file is `:<mode> <mode> <id> <id> <status>`, then its path.
    const each = (record: Buffer): void => {
      if (entry === "") {
        entry = record.toString("latin1");
        return;
      }
      if (/^:(?:\d+ )?160000 /.test(entry)) passedOver.push(record);
      entry = "";
    };
    yield {
      args: ["diff-files", "--ignore-submodules=dirty", "--raw", "--no-renames", "-z"],
      read: (fd) => readRecords(fd, each),
    };
    if (passedOver.length > 0) {
      const byName = ["--force", "--pathspec-from-file=-", "--pathspec-file-nul"];
      yield { args: ["--literal-pathspecs", ...add, ...byName], input: records(passedOver) };
    }
  }
  /** Stages as `staging` says into the index `env` names, a copy or a new one, with the filters `env` leaves on. */
  const stageAll = (cwd: string, env: NodeJS.ProcessEnv): void => {
    for (const { args, input, read } of staging(cwd, env)) {
      if (read === undefined) outputOf(args, spawnGit(cwd, args, { env, input }));
      else eachOutput(cwd, args, { env, input }, read);
    }
  };
  /** True when a repository is checked out at `at`: its `.git` is there, and its work tree is that directory, no other. */
  const isCheckedOut = (at: string): boolean => {
    if (!existsSync(pathBytes(join(at, ".git")))) return false;
    const dir = startablePath(at);
    const top = spawnGit(dir, ["rev-parse", "--show-toplevel"], { env });
    if (top.status !== 0) return false;
    // Compared as files, not as paths: a link above the work tree, or the case of a name, gives one directory two paths.
    const theirs = statSync(top.stdout.replace(/\n$/, ""), { throwIfNoEntry: false });
    const own = statSync(dir);
    return theirs !== undefined && theirs.dev === own.dev && theirs.ino === own.ino;
  };
  /** Copies the index at `index`, when there is one, to `copy`. */
  const copyIndex = (index: string, copy: string): void => {
    if (!existsSync(index)) return;
    copyFileSync(index, copy);
    // git hashes a file again when its recorded stat is as new as the index: a same-size edit in that second looks
    // clean otherwise. The copy keeps the index's time, so that check holds for it too.
    const { atime, mtime } = statSync(index);
    utimesSync(copy, atime, mtime);
  };
  /**
   * The id `Git.tree` gives, with `without` left out. With `unlisted` false, what the directory of a submodule that is not
   * checked out holds is left out too: `unrecorded` names such a submodule itself, and not the one that holds it. The
   * filters `recorded` run for the work tree itself; in its submodules, and when `submodule` says `cwd` is one, those that
   * hold there (outerFilters).
   */
  const tree = (
    cwd: string,
    without: readonly string[] = [],
    {
      unlisted = true,
      recorded = {},
      submodule = false,
    }: { unlisted?: boolean; recorded?: Conversions["filters"]; submodule?: boolean } = {},
  ): string => {
    // `git add --all` into a copy of the index, so the work tree's own index stays as it is. The copy keeps the
    // index's file stats, so git hashes only the files that changed. `without` is dropped from that copy before the
    // id is taken, and the work tree itself is not changed.
    const dir = mkdtempSync(join(tmpdir(), "pharn-loop-index-"));
    try {
      const copy = join(dir, "index");
      copyIndex(indexOf(cwd), copy);
      // The hooks the configuration names are read once for this tree id, and are off for each git call that makes it;
      // so is each filter, whose program a turn can set or change (CORE-1345, CORE-1393), but those the run recorded
      // before its first step (CORE-1369).
      const what = "the read of the work tree";
      const off = filtersOff(cwd, namesAsFound(cwd, hooksOff(cwd, env), what), dir, recorded, { submodule });
      // Each of them: one that only writes the index can start a filter too. The few that cannot, which list the index or
      // read a setting, go with them, for a few milliseconds each.
      const scoped = supervised({ ...off, GIT_INDEX_FILE: copy }, what);
      const run = (args: string[]): string => outputOf(args, spawnGit(cwd, args, { env: scoped }));
      stageAll(cwd, scoped);
      for (const path of without) {
        const target = removablePathInWorktree(cwd, path);
        if (target !== null)
          run(["--literal-pathspecs", "rm", "--cached", "-q", "-f", "--ignore-unmatch", "--", target]);
      }
      const id = run(["write-tree"]).trim();
      // A submodule is recorded by its commit, not its files: the id of each checked-out submodule's own work tree is
      // added, so an edit inside one changes the result too, and so is the id of the files in the directory of one that is
      // not checked out, which git lists nowhere (CORE-1266).
      const gitlinkPaths: Buffer[] = [];
      eachRecord(cwd, ["ls-files", "--stage", "-z"], { env: scoped }, (entry) => {
        if (entry.subarray(0, 7).toString("latin1") === "160000 ")
          gitlinkPaths.push(entry.subarray(entry.indexOf(9) + 1));
      });
      // Each one's path and its tree id, NUL between them and between submodules: the bytes hashed are those of the
      // text they were before paths were read as bytes, so a UTF-8 path gives the id it gave.
      const submodules = gitlinkPaths.flatMap((path) => {
        const name = pathText(path);
        const at = join(cwd, name);
        // git cannot be started in a checked-out one whose path is not UTF-8: named as the work tree has it.
        if (existsSync(pathBytes(join(at, ".git")))) startablePath(name);
        const held = isCheckedOut(at)
          ? tree(startablePath(at), [], { unlisted, recorded, submodule: true })
          : unlisted
            ? filesId(at)
            : null;
        return held === null ? [] : [Buffer.concat([path, NUL, Buffer.from(held)])];
      });
      if (submodules.length === 0) return id;
      return `${id}+${createHash("sha1").update(records(submodules).subarray(0, -1)).digest("hex")}`;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  /** The environment of a git that reads its objects from `objects`, an object directory, or, without it, as it finds them. */
  const readingFrom = (objects: string | undefined): NodeJS.ProcessEnv =>
    objects === undefined ? env : { ...env, GIT_OBJECT_DIRECTORY: objects };
  /** The object directory of the repository of the submodule checked out at `dir`. */
  const objectsOf = (dir: string): string =>
    outputOf(FIND_OBJECTS, spawnGit(dir, FIND_OBJECTS, { env })).replace(/\n$/, "");
  /** The commits and trees of submodules each copy holds, by its object directory, and whether with their files. */
  const copied = new Map<string, Map<string, boolean>>();
  /**
   * Copies into `objects`, the object directory of a copy of the run's objects, what the repository of the submodule
   * checked out at `dir` holds of `roots`, commits and trees: every tree of theirs and, with `blobs`, every file; and of
   * `ids`, files on their own (CORE-1383). git reads an object by the id it is stored under and does not hash it, and an
   * agent turn can store one under another's id there too, so they are copied as the run's own are (`copyObjects` in
   * objects.ts): `git pack-objects` reads them, and `git index-pack` names each by the hash of its content. One directory
   * holds the project's objects and its submodules', since an id names one content whichever repository it came from.
   * The repository is read through a git directory made for the call, with none of its configuration, and nothing is
   * fetched. What it does not hold is passed over: the read that needs it fails, or counts the file as another. Throws
   * when git fails or takes longer than copyLimitMs, and when the content of an object is not its id's, naming it.
   * Without `objects`, as before the first agent turn, nothing is copied. With `project`, the object directory of the
   * project's own repository, the objects are read there. git is then not asked in `dir` where they are, since the
   * environment `run` was started with can name another place by a relative path.
   */
  const hold = (
    dir: string,
    objects: string | undefined,
    { roots = [], blobs = false, ids = [] }: { roots?: readonly string[]; blobs?: boolean; ids?: readonly string[] },
    project?: string,
  ): void => {
    const whose = project === undefined ? `the submodule checked out at ${JSON.stringify(dir)}` : "the base";
    if (objects === undefined) return;
    const known = copied.get(objects) ?? new Map<string, boolean>();
    copied.set(objects, known);
    const wanted = [...new Set(roots)].filter((id) => known.get(id) !== true && (blobs || !known.has(id)));
    const [first = wanted[0]] = ids;
    if (first === undefined) return;
    const deadline = Date.now() + copyLimitMs;
    const scratch = mkdtempSync(join(tmpdir(), "pharn-loop-submodule-"));
    try {
      const own = { ...ownGitEnv(env), ...NO_FETCH, GIT_DIR: scratch };
      const from = { ...own, GIT_OBJECT_DIRECTORY: project ?? objectsOf(dir) };
      const to = { ...own, GIT_OBJECT_DIRECTORY: objects };
      const limited = (call: GitCall): GitCall => ({ ...call, timeout: Math.max(1, deadline - Date.now()) });
      const run = (args: readonly string[], call: GitCall): string =>
        outputOf(args, spawnGit(scratch, args, limited(call)));
      const eachLine = (args: readonly string[], call: GitCall, each: (line: string) => void): void =>
        eachRecord(scratch, args, limited(call), (line) => each(line.toString("latin1")), 0x0a);
      /** Those of `asked` that git finds in `at`, or, with `there` false, does not. */
      const which = (at: NodeJS.ProcessEnv, asked: readonly string[], there: boolean): string[] => {
        const found: string[] = [];
        if (asked.length === 0) return found;
        eachLine(["cat-file", "--batch-check"], { env: at, input: lines(asked) }, (line) => {
          const [id = "", type] = line.split(" ");
          if ((type !== "missing") === there) found.push(id);
        });
        return found;
      };
      run(["init", "--quiet", "--bare", "--template=", `--object-format=${idHash(first.length)}`, scratch], {
        env: own,
      });
      const present = which(from, wanted, true);
      const listed = new Set(which(from, ids, true));
      if (present.length > 0) {
        const filter = blobs ? [] : ["--filter=blob:none"];
        const list = ["rev-list", "--objects", "--no-object-names", "--no-walk", "--missing=print", ...filter];
        eachLine([...list, "--end-of-options", ...present, "--"], { env: from }, (line) => {
          if (!line.startsWith("?")) listed.add(line);
        });
      }
      if (listed.size > 0) {
        // Among the copy's own packs, where git reads it only once `index-pack` has written its index.
        const pack = join(objects, "pack", `pack-${randomBytes(20).toString("hex")}.pack`);
        const fd = openSync(pack, "wx", 0o600);
        try {
          const input = lines([...listed]);
          run(["pack-objects", "--stdout", "--delta-base-offset", "-q"], { env: from, input, stdout: fd });
        } finally {
          closeSync(fd);
        }
        run(["index-pack", pack], { env: to });
        const lacked = which(to, [...listed], false);
        if (lacked.length > 0) {
          const named = lacked.slice(0, NAMED_AT_MOST).join(", ");
          const more = lacked.length > NAMED_AT_MOST ? ` and ${lacked.length - NAMED_AT_MOST} more` : "";
          throw new NotItsIdError(
            `git's objects ${named}${more} do not hold what their ids name, in the repository of ${whose}`,
          );
        }
      }
      for (const id of present) known.set(id, blobs);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ETIMEDOUT") throw error;
      throw new Error(`the copy of the objects of ${whose} was killed at its limit of ${copyLimitMs / 1000}s`);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  };
  /**
   * The tree of `of` in the repository checked out at `dir`, or null when it does not hold that commit. Not read from a
   * copy: git hashes a commit whose tree it is asked for, and not the trees and files below it.
   */
  const treeOf = (dir: string, of: string): string | null => {
    const read = spawnGit(dir, ["rev-parse", "--verify", "--quiet", `${of}^{tree}`], { env });
    return read.status === 0 ? read.stdout.trim() : null;
  };
  /** The submodules `treeish` records, at any depth, each as its path and the commit it points to (`gitlinks`). */
  const gitlinks = (cwd: string, treeish: string, objects?: string): { path: string; commit: string }[] => {
    const links: { path: string; commit: string }[] = [];
    // `-d` lists the trees and the submodules, never a file: the listing stays small however many files the tree holds.
    // Each entry is "<mode> <type> <object>\t<path>"; a submodule is mode 160000, type commit.
    eachRecord(cwd, ["ls-tree", "-r", "-d", "-z", "--full-tree", treeish], { env: readingFrom(objects) }, (entry) => {
      const tab = entry.indexOf(9);
      if (tab === -1) return;
      const head = entry.subarray(0, tab).toString("latin1");
      if (!head.startsWith("160000 commit ")) return;
      links.push({ path: pathText(entry.subarray(tab + 1)), commit: head.slice("160000 commit ".length) });
    });
    return links;
  };
  /** The files `treeish` holds, and the reader of their texts (`filesOf`). */
  const filesOf = (cwd: string, treeish: string, limitMs = BASE_READ_TIMEOUT_MS, objects?: string): TreeFiles => {
    const reads = { ...env, ...NO_PROMPT };
    const started = performance.now();
    /** `run` with the time that is left of the limit, which 0 would turn off. */
    const limited = <Result>(run: (timeout: number) => Result): Result => {
      try {
        return run(Math.max(1, Math.ceil(limitMs - (performance.now() - started))));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ETIMEDOUT") throw error;
        throw new ReadTimeLimitError(
          `reading the files of ${treeish} was killed at its limit of ${limitMs / 1000}s: in a partial clone git ` +
            "fetches the files it lacks from your remote, and the fetch did not end",
        );
      }
    };
    const ids = new Map<string, string>();
    limited((timeout) =>
      eachRecord(
        cwd,
        ["ls-tree", "-r", "-z", "--full-tree", treeish],
        { env: { ...readingFrom(objects), ...NO_PROMPT }, timeout },
        (entry) => {
          const tab = entry.indexOf(0x09);
          const [, type, id = ""] = entry.subarray(0, tab).toString("latin1").split(" ");
          const path = entry.subarray(tab + 1);
          if (type === "blob" && isUtf8(path)) ids.set(path.toString("utf8"), id);
        },
      ),
    );
    /**
     * The contents of `treeish` the repository lacks, listed once, before the first read. `--missing=print` turns git's
     * own fetch off, and is what git's documentation of partial clones names to find what to fetch in bulk. In a
     * repository that is not a partial clone nothing is missing, and no later call is made for it.
     */
    let missing: Set<string> | null = null;
    const lacking = (): Set<string> => {
      if (missing !== null) return missing;
      const lacked = new Set<string>();
      const args = ["rev-list", "--objects", "--no-object-names", "--no-walk", "--missing=print", treeish];
      limited((timeout) =>
        eachRecord(
          cwd,
          args,
          { env: reads, timeout },
          (line) => {
            if (line[0] === 0x3f) lacked.add(line.toString("latin1", 1));
          },
          0x0a,
        ),
      );
      missing = lacked;
      return lacked;
    };
    /**
     * Fetches `wanted`, blobs the repository lacks, together. `git cat-file` fetches each object it lacks on its own;
     * `git pack-objects`, since git 2.29, asks the promisor remotes for all it is given and lacks in one fetch, the one
     * git makes for a missing object, whichever remotes and settings the repository has. The pack it writes is not kept:
     * the fetch has put the objects in the repository.
     */
    const fetchTogether = (wanted: readonly string[]): void => {
      const args = ["pack-objects", "--stdout", "--quiet", "--window=0"];
      const quiet = hooksOff(cwd, reads);
      limited((timeout) => {
        const packed = spawnGit(cwd, args, { env: quiet, timeout, input: lines(wanted), stdout: "ignore" });
        outputOf(args, packed);
      });
      for (const id of wanted) lacking().delete(id);
    };
    return {
      paths: new Set(ids.keys()),
      texts: (paths, largest = GIT_BUFFER) => {
        const asked = new Map<string, string>();
        for (const path of paths) {
          const id = ids.get(path);
          if (id !== undefined) asked.set(path, id);
        }
        const wanted = [...new Set(asked.values())];
        if (wanted.length === 0) return new Map();
        const lacked = wanted.filter((id) => lacking().has(id));
        if (lacked.length > 0 && !fetches) {
          throw new LackedObjectError(
            `the repository lacks the object ${lacked[0]} of ${treeish}, and is not to fetch it`,
          );
        }
        if (lacked.length > 0) fetchTogether(lacked);
        // What is still missing is an error: read with no fetch of its own, one object at a time.
        const held = withoutFetch(reads);
        const small: string[] = [];
        const large: string[] = [];
        const check = ["cat-file", "--batch-check"];
        limited((timeout) =>
          eachRecord(
            cwd,
            check,
            { env: held, timeout, input: lines(wanted) },
            (line) => {
              const [id = "", type, size] = line.toString("latin1").split(" ");
              if (type === "tree" || type === "commit" || type === "tag") throw notItsId(id);
              if (type !== "blob") throw new Error(`git cannot read the object ${id} of ${treeish}`);
              (Number(size) <= largest ? small : large).push(id);
            },
            0x0a,
          ),
        );
        const texts = new Map<string, string>();
        if (small.length > 0) {
          limited((timeout) =>
            eachObject(cwd, ["cat-file", "--batch"], { env: held, timeout, input: lines(small) }, (object) => {
              if (object.content === null) throw new Error(`git cannot read the object ${object.id} of ${treeish}`);
              checkBlob(object.id, object.content);
              texts.set(object.id, object.content.toString("utf8"));
            }),
          );
        }
        // The size is that of the object stored under the id, which a turn can choose: a larger one is hashed too. One that
        // is not larger as it is read now is stored twice, once under another's id.
        for (const id of large) {
          const size = limited((timeout) => checkedSize(cwd, id, { env: held, timeout }));
          if (size <= largest) throw notItsId(id);
        }
        return new Map([...asked].map(([path, id]) => [path, texts.get(id)]));
      },
    };
  };
  /** The directories `treeish` holds at any depth, a submodule counted as one (`directories`). */
  const directories = (cwd: string, treeish: string, objects?: string): string[] => {
    const paths: string[] = [];
    // Each entry is "<mode> <type> <object>\t<path>", as for gitlinks.
    eachRecord(cwd, ["ls-tree", "-r", "-d", "-z", "--full-tree", treeish], { env: readingFrom(objects) }, (entry) => {
      const tab = entry.indexOf(9);
      if (tab !== -1) paths.push(pathText(entry.subarray(tab + 1)));
    });
    return paths;
  };
  /**
   * The submodules `treeish` records whose directory under `cwd` holds other files than the commit recorded for it, at
   * any depth, each as its path with `prefix` before it and the id of what it holds (`unrecordedSubmodules`).
   */
  const unrecorded = (
    cwd: string,
    treeish: string,
    prefix: string,
    filters: Conversions["filters"],
    objects?: string,
  ): [string, string][] => {
    const found: [string, string][] = [];
    for (const { path, commit } of gitlinks(cwd, treeish, objects)) {
      const at = join(cwd, path);
      // Each id starts with the recorded commit: the same files held against another commit are another change.
      if (!isCheckedOut(at)) {
        const id = filesId(at);
        if (id !== null) found.push([`${prefix}${path}`, `${commit} ${id}`]);
        continue;
      }
      const dir = startablePath(at);
      // The recorded commit's tree, read in the submodule's own repository: none when it does not hold that commit.
      const recordedTree = treeOf(dir, commit);
      const held = tree(dir, [], { unlisted: false, recorded: filters, submodule: true });
      const plus = held.indexOf("+");
      const heldTree = plus === -1 ? held : held.slice(0, plus);
      hold(dir, objects, { roots: recordedTree === null ? [heldTree] : [recordedTree, heldTree] });
      const id = `${commit} ${held}`;
      if (recordedTree === null || heldTree !== recordedTree) found.push([`${prefix}${path}`, id]);
      // Its own submodules are read against the commits its work tree records, whether or not it is named: a submodule
      // named for one file must not hide another below it.
      const below = unrecorded(dir, heldTree, `${prefix}${path}/`, filters, objects);
      found.push(...below);
      if (recordedTree === null || heldTree === recordedTree) continue;
      // One of them at another commit than its recorded commit holds is named with it: git shows no such move in it when
      // its .gitmodules says `ignore = all`, so its own name alone would point at nothing. It takes the id of the one
      // that holds it, so it counts for a turn exactly when that one does. One already named keeps its own id, and one
      // that is not checked out is left out: the id of the one that holds it does not follow the files in its directory.
      const named = new Set(below.map(([name]) => name));
      const before = new Map(gitlinks(dir, recordedTree, objects).map((link) => [link.path, link.commit]));
      for (const own of gitlinks(dir, heldTree, objects)) {
        const was = before.get(own.path);
        if (was === undefined || was === own.commit) continue;
        const name = `${prefix}${path}/${own.path}`;
        if (!named.has(name) && existsSync(pathBytes(join(dir, own.path, ".git")))) found.push([name, id]);
      }
    }
    return found;
  };
  /**
   * True when git reads `core.sparseCheckout` as true in the repository checked out at `at`: a checkout there, such as
   * the setup command's `git submodule update`, leaves out what its sparse checkout says, and a test could write such a
   * file and remove it unseen (CORE-1342). Throws when git fails to read it.
   */
  const setsSparseCheckout = (at: string): boolean => {
    const args = ["config", "--type=bool", "--get", "core.sparseCheckout"];
    const read = spawnGit(startablePath(at), args, { env });
    // 1: not set.
    if (read.status === 1 && read.stdout === "") return false;
    return outputOf(args, read).trim() === "true";
  };
  /**
   * The paths, as git's bytes, of the files the index of the work tree at `cwd` marks skip-worktree (`S`, or `s` when
   * also assume-unchanged) that the work tree does not hold: those `stageAll` keeps as indexed (`leftOut`). A gitlink is
   * passed over.
   */
  const leftOutIn = (cwd: string): Buffer[] => {
    const found: Buffer[] = [];
    eachRecord(cwd, ["ls-files", "--stage", "-v", "-z"], { env }, (entry) => {
      // `<tag> <mode> <object> <stage>\t<path>`.
      const tab = entry.indexOf(0x09);
      if (tab === -1 || !/^[sS]$/.test(String.fromCharCode(entry[0] ?? 0))) return;
      const path = entry.subarray(tab + 1);
      if (entry.subarray(2, tab).toString("latin1").startsWith("160000 ")) return;
      // Not followed: a committed symbolic link whose target is missing is on disk all the same.
      if (lstatIfPresent(within(cwd, path)) === undefined) found.push(path);
    });
    return found;
  };
  /**
   * A hash of the paths of the files of `tree` that the work tree at `dir` does not hold, however they came to be left
   * out: by its sparse checkout, by a mark in its index, or removed. Only their names are read, never a content, which a
   * partial clone may lack; from `objects`, an object directory, when it is given: a turn can store a tree without a file
   * under the id of one that names it (CORE-1383).
   */
  const leftOutId = (dir: string, tree: string, objects?: string): string => {
    const hash = createHash("sha1");
    eachRecord(dir, ["ls-tree", "-r", "-z", "--full-tree", tree], { env: readingFrom(objects) }, (entry) => {
      // `<mode> <type> <object>\t<path>`. A submodule is read by itself, below.
      const tab = entry.indexOf(0x09);
      if (entry.subarray(0, tab).toString("latin1").startsWith("160000 ")) return;
      const path = entry.subarray(tab + 1);
      if (lstatIfPresent(within(dir, path)) === undefined) hash.update(records([path]));
    });
    return hash.digest("hex");
  };
  /**
   * The submodules `treeish` records that are not checked out under `cwd`, at any depth, each as its path with `prefix`
   * before it and its id (`notCheckedOut`). `then` is the tree that the commit of `cwd`'s repository recorded for `before`
   * holds, when `cwd` is a submodule that was not checked out for it, else null. `holders` gives the directories that hold
   * the run's own submodule repositories, but for the `.git` directories of the submodules in `cwd`.
   */
  const absent = (
    cwd: string,
    treeish: string,
    prefix: string,
    before: Readonly<Record<string, string>>,
    then: string | null,
    leftOut: boolean,
    holders: () => Holders,
    objects?: string,
  ): [string, string][] => {
    const found: [string, string][] = [];
    let above: Holders | undefined;
    const was = new Map(then === null ? [] : gitlinks(cwd, then, objects).map((link) => [link.path, link.commit]));
    for (const { path, commit } of gitlinks(cwd, treeish, objects)) {
      const name = `${prefix}${path}`;
      const at = join(cwd, path);
      if (!isCheckedOut(at)) {
        if (was.get(path) !== commit) found.push([name, commit]);
        continue;
      }
      const dir = startablePath(at);
      const recorded = treeOf(dir, commit) ?? treeOf(dir, "HEAD");
      const commitThen = was.get(path) ?? commitNotCheckedOut(before, name);
      const thenTree = commitThen === undefined || recorded === null ? null : treeOf(dir, commitThen);
      hold(dir, objects, { roots: [recorded, thenTree].filter((tree) => tree !== null) });
      // One whose repository sets a sparse checkout counts as not checked out: the gate would not run on every file of
      // the commit recorded for it. With `leftOut`, so does one whose index leaves a file off the disk, however it did,
      // and one `before` has with a hash, whatever its repository sets now, while a file is not there. Its id says what
      // is not there, so that one that leaves out other files, or was or is not checked out at all, is another
      // (CORE-1376). Its own submodules are read too.
      const marks: string[] = [];
      const counts = setsSparseCheckout(at) || (leftOut && leftOutIn(dir).length > 0);
      if (counts || (leftOut && wasSparse(before, name))) {
        const missing = recorded === null ? "none" : leftOutId(dir, recorded, objects);
        if (counts || missing !== NOTHING_LEFT_OUT) marks.push(missing);
      }
      // So does one whose git directory is not the run's: a round makes only the run's own again as git clones them, so
      // another could name a program that the setup command's git starts (CORE-1375).
      above ??= holders();
      const dotGit = directoryIn(cwd, `${path}/.git`);
      const held = dotGit === null ? above : { ...above, repositories: [...above.repositories, dotGit] };
      if (!isRenewed(held, git(dir, "rev-parse", "--absolute-git-dir"))) marks.push(ELSEWHERE);
      // Inside one that was not checked out for `before`, which could not name it, this one was not checked out either:
      // with `leftOut`, one that leaves files out now is another.
      if (marks.length > 0 && (leftOut || was.get(path) !== commit)) found.push([name, [commit, ...marks].join(" ")]);
      if (recorded === null) continue;
      found.push(...absent(dir, recorded, `${name}/`, before, thenTree, leftOut, () => held, objects));
    }
    return found;
  };
  /** The files git does not ignore in the work tree at `cwd`, its checked-out submodules' included (`files`). */
  const files = (cwd: string): string[] => {
    // A set: an unmerged path is listed once per stage.
    const listed = new Set<string>();
    const args = ["ls-files", "-z", "--full-name", "--cached", "--others", "--exclude-standard", "--", ALL_PATHS];
    eachRecord(cwd, args, { env: supervised(env, "the list of the work tree's files") }, (entry) => {
      // A repository nested in the work tree, untracked, is one entry ending in "/"; a submodule is its path. Each of
      // them, checked out, is read as `tree` reads it.
      const slash = entry.at(-1) === SLASH;
      const path = slash ? entry.subarray(0, -1) : entry;
      if (isDirectory(within(cwd, path))) {
        if (!existsSync(within(cwd, path, ".git"))) return;
        const name = pathText(path);
        for (const file of files(join(cwd, startablePath(name)))) listed.add(`${name}/${file}`);
      } else if (!slash) {
        listed.add(pathText(path));
      }
    });
    return [...listed];
  };
  /** Runs a write with `quiet`, `env` with the configuration's hooks off for the operation it is part of. */
  const write = (cwd: string, quiet: NodeJS.ProcessEnv, ...args: string[]): string =>
    outputOf(args, spawnGit(cwd, args, { env: quiet })).trim();
  /** The worktrees of the repository at `root`, each as the lines of its `git worktree list --porcelain` record. */
  const worktreeRecords = (root: string): string[][] => recordsOf(git(root, ...WORKTREES));
  /** The path of each of those worktrees, the main one first, and whether it is a bare repository. */
  const worktrees = (root: string): { path: string; bare: boolean }[] =>
    worktreeRecords(root).flatMap(([first = "", ...rest]) =>
      first.startsWith("worktree ") ? [{ path: first.slice("worktree ".length), bare: rest.includes("bare") }] : [],
    );
  const succeeds = (cwd: string, ...args: string[]): boolean =>
    spawnGit(cwd, args, { env, stdout: "ignore" }).status === 0;
  /** The commit `name` names, or null when it names none. */
  const commitOf = (cwd: string, name: string): string | null => {
    const result = spawnGit(cwd, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`], { env });
    return result.status === 0 ? result.stdout.trim() : null;
  };
  const commonDirOf = (root: string): string => pathFrom(root, git(root, ...COMMON_DIR));
  /** What of the repository at `root` also leads to `ref`, or is at the commit `at`: see leadingTo. Its gits run with `reads`. */
  const leadToRef = (root: string, ref: string, path?: string, at?: string, reads = env): string[] => {
    const ask = (args: string[]): string => outputOf(args, spawnGit(root, args, { env: reads })).trim();
    const refs = ask(REFS);
    const worktrees = recordsOf(ask(WORKTREES));
    return leadingTo(ref, { refs, worktrees, common: pathFrom(root, ask(COMMON_DIR)) }, path, at);
  };
  /** What of the repository at `root` also leads to `branch`, but for HEAD of the worktree at `path` (Git.leadTo). */
  const leadTo = (root: string, branch: string, path?: string): string[] =>
    leadToRef(root, `refs/heads/${branch}`, path);
  /** The full name of the branch HEAD of the work tree at `cwd` names, or null (Git.headRef). */
  const headRef = (cwd: string): string | null => {
    const result = spawnGit(cwd, HEAD_REF, { env });
    return result.status === 0 ? result.stdout.trimEnd() : null;
  };
  /**
   * Points `ref`, one of the run's own that no branch is, at `commit`, in the repository at `root`, and nothing else: throws,
   * with the ref as it was, when something else leads there, as `main` can that a turn made a link to its file (CORE-1643).
   */
  const writeOwnRef = (root: string, quiet: NodeJS.ProcessEnv, ref: string, commit: string, why: string): void => {
    // Of this ref alone: when it is not there, `rev-parse` takes a branch whose own name is the whole of this one for it.
    const own = spawnGit(root, ["show-ref", "--verify", "--hash", ref], { env });
    const was = own.status === 0 ? own.stdout.trim() : null;
    const alone = (others: string[]): void => {
      if (others.length === 0) return;
      const said = `it would move more than the run's own ${ref}, to which these lead too: ${others.join(", ")}`;
      throw new Error(said, { cause: said });
    };
    alone(leadToRef(root, ref));
    // Such as the run's branch, at its last commit.
    const there = new Set(leadToRef(root, ref, undefined, commit));
    // The ref itself: a turn can have made it lead to a branch of the person's.
    write(root, quiet, "update-ref", "--no-deref", "-m", why, ref, commit);
    try {
      // git names no symbolic ref to a ref that is not there: only now does one lead to it. Nor does it say that one leads
      // there by a file beside `refs`: that one is at the commit now, and was not before.
      alone(leadToRef(root, ref, undefined, commit).filter((name) => !there.has(name)));
    } catch (error) {
      const back = was === null ? ["-d", ref] : [ref, was];
      write(root, quiet, "update-ref", "--no-deref", ...back, commit);
      throw error;
    }
  };
  /** Deletes a branch from `at` alone, and only when nothing else leads to it (Git.deleteBranch). */
  const deleteBranch = (root: string, branch: string, at: string): void => {
    const others = leadTo(root, branch);
    if (others.length > 0) {
      throw new Error(`these lead to it, and could name no commit without it: ${others.join(", ")}`);
    }
    // Deleted only from `at`, so a branch that someone moved meanwhile is kept.
    write(
      root,
      hooksOff(root, env),
      "update-ref",
      "-m",
      "pharn-loop: the run did not start",
      // Itself: a program git started can have made it a name for another branch, a person's.
      "--no-deref",
      "-d",
      `refs/heads/${branch}`,
      at,
    );
  };
  /** What git records of the worktree at `path` in the repository at `root`, as its lines, or undefined for none. */
  const recordOf = (root: string, path: string): string[] | undefined => recordFor(path, worktreeRecords(root));
  /**
   * The git directory of the run's worktree `path`, once the directory there is that worktree: a directory itself, not a
   * symbolic link to one, whose `.git` names the directory git records for this path in the repository at `root`, and
   * the repository's own git directory, which that one shares and its `commondir` names. Throws otherwise, as
   * `git worktree remove` refuses a directory whose `.git` does not point back. `listed` is what git says of that repository,
   * when it was asked already.
   */
  const runGitDir = (
    root: string,
    path: string,
    listed?: { worktrees: string[][]; common: string },
  ): { gitDir: string; commonDir: string } => {
    if (!isRunId(basename(path))) throw new Error(`not a run's worktree: ${path}`);
    if (recordFor(path, listed?.worktrees ?? worktreeRecords(root)) === undefined)
      throw new Error(`${path} is not a worktree of this repository`);
    const dotGit = join(path, ".git");
    if (lstatIfPresent(path)?.isDirectory() !== true || lstatIfPresent(dotGit)?.isFile() !== true) {
      throw new Error(`${path} is not the worktree git records there: it was replaced`);
    }
    const named = readFileSync(dotGit, "utf8").match(/^gitdir: (.+?)\n*$/s)?.[1];
    const real = named === undefined ? undefined : realpathIfPresent(resolve(path, named));
    const commonDir = listed?.common ?? commonDirOf(root);
    // Its record must name this very path: a turn could make one elsewhere with `git worktree add` and name it in the
    // `.git` here. No other record is read: one of another worktree that this user cannot read stops nothing.
    const target = placeOf(path);
    const pointsHere = (dir: string): boolean => {
      const recorded = readIfThere(join(dir, "gitdir"))?.trim() ?? "";
      return recorded !== "" && placeOf(dirname(resolve(dir, recorded))) === target;
    };
    const isNamed = (dir: string): boolean => {
      try {
        return realpathSync(dir) === real;
      } catch {
        return false;
      }
    };
    const own = recordDirs(commonDir).find((dir) => isNamed(dir) && pointsHere(dir));
    if (own === undefined) throw new Error(`${path} is not the worktree git records there: its .git names another`);
    // A round writes and removes files there: a link could lead to another directory (CORE-1375).
    if (lstatIfPresent(own)?.isDirectory() !== true) {
      throw new Error(`${path} is not the worktree git records there: ${JSON.stringify(own)} is a symbolic link`);
    }
    // The setup command's git reads the configuration `commondir` leads to, and a turn can write it (CORE-1375).
    // As git finds it, each link of the path followed before a `..` in it: `resolve` takes the `..` first.
    const shares = readIfThere(join(own, "commondir"))?.replace(/\n$/, "");
    if (shares === undefined || !isSamePlace(isAbsolute(shares) ? shares : `${own}/${shares}`, commonDir)) {
      throw new Error(`${path} shares another git directory than this repository's: its commondir was changed`);
    }
    // The same through the directory above it, whose `commondir` can still name the repository's by an absolute path.
    if (lstatIfPresent(dirname(own))?.isDirectory() !== true) {
      throw new Error(`${path} is not the worktree git records there: ${dirname(own)} is a symbolic link`);
    }
    return { gitDir: own, commonDir };
  };
  /**
   * The SHA-256 of the key file `key` of git-crypt in the git directory `gitDir`, or null when there is none. git-crypt
   * opens the file by its name, so a symbolic link there is followed to the file it reads.
   */
  const gitCryptKeyDigest = (gitDir: string, key: string): string | null => {
    let file: string;
    try {
      file = realpathSync(join(gitDir, GIT_CRYPT_DIR, "keys", key));
    } catch {
      return null;
    }
    return hashFileAt(Buffer.from(file), () => createHash("sha256"))?.digest ?? null;
  };
  /**
   * The files of `commit` that the work tree at `cwd` holds otherwise than the commit does: a regular file with other
   * bytes or another executable bit, a symbolic link with another target, or a file of another type. git reads the
   * commit through the worktree's git directory `gitDir`, in `reads`, and fetches no object a partial clone lacks. A
   * file that is not there is not counted: the checkout before the call writes every file whatever sparse checkout is
   * set (CORE-1342), so only something after it removes one, or the file system, which takes a file `foo` and a
   * directory `Foo` for one, and the tree git would then record names it (leaveCommitAlone in the driver). What a
   * submodule holds is not read: submoduleReadBack does that. Each file is read once (CORE-1345), one a filter converts
   * twice: its blob id is hashed, or, for a file that the `.gitattributes` of `before`, a commit or a tree, and the
   * commit's own both keep in Git LFS and whose blob is a pointer, the SHA-256 the pointer names, when the file has the
   * size the pointer names. Such a file that holds the content its pointer names counts as the commit's, and so does
   * one that git writes the same way from the commit and its own `.gitattributes` alone, such as `*.bat text eol=crlf`
   * or `ident`. Both are told in a git directory made for the call outside the repository, which reads the objects of
   * `objects`, the repository's object directory, and no configuration but what `git init` writes there: not the
   * repository's, the user's or the system's, nor an attributes file.
   *
   * So do two kinds of files that a filter converts, one the commit's own `.gitattributes` name and `conversions`
   * records from before the run's first step (CORE-1369). A file with the same blob and the same bytes as the base's
   * checkout wrote at that path. And a file the run changed that git-crypt encrypts: the commit holds it encrypted, the
   * key is the one recorded, and git writes the same bytes from the commit, its own `.gitattributes`, the recorded
   * filter and that key alone. So is a file the setup command wrote there before the first turn, which `before` holds
   * and `conversions` does not. Any other file the run changed under git-crypt, by the
   * attributes of the commit or of `before`, is in `edited`, whatever it holds: a turn can change the key, and can keep
   * the filter from running when it commits, also by taking it out of the commit's own `.gitattributes`.
   *
   * With `record`, `commit` is the base: each file a filter of `conversions` converts is returned in `files`, and counts
   * as the commit's. Throws when git fails.
   */
  const readBack = (
    cwd: string,
    {
      gitDir,
      commit,
      before,
      reads,
      objects,
      conversions,
      record = false,
      beforeSetup,
      provide = () => {},
      givenToLfs,
    }: {
      gitDir: string;
      commit: string;
      before: string;
      reads: NodeJS.ProcessEnv;
      objects: string;
      conversions: Conversions;
      record?: boolean;
      beforeSetup?: SetupFiles | undefined;
      /** Puts the blobs it is given in `objects` before they are read there, when that is a copy without them. */
      provide?: (blobs: readonly string[]) => void;
      /** The files, by path as latin1, that git gave to git-lfs at the checkout just made: with it, another in Git LFS differs. */
      givenToLfs?: ReadonlySet<string>;
    },
  ): ReadBack => {
    const read = withoutFetch(reads);
    const gitArgs = [`--git-dir=${gitDir}`];
    const listing = [...gitArgs, "ls-tree", "-r", "-z", "--full-tree"];
    const scratch = mkdtempSync(join(tmpdir(), "pharn-loop-checkout-"));
    try {
      const dir = join(scratch, "git");
      // Empty: git reads the attributes of a checkout from the index, then from the work tree's files.
      const work = join(scratch, "work");
      mkdirSync(work);
      // No variable of git's own but these: one such as GIT_CONFIG_COUNT would set what the files no longer can.
      const own = { ...ownGitEnv(env), ...NO_FETCH };
      const run = (args: readonly string[], call: GitCall): Buffer =>
        outputOf(args, spawnGit(work, args, { ...call, bytes: true }));
      let made = false;
      const indexes = new Map<string, NodeJS.ProcessEnv>();
      /**
       * The environment of an index named `name` of `treeish` in the scratch git directory, read the first time it is
       * asked for, as the directory is made.
       */
      const indexed = (name: string, treeish: string): NodeJS.ProcessEnv => {
        const done = indexes.get(name);
        if (done !== undefined) return done;
        if (!made) {
          run(["init", "--quiet", "--bare", "--template=", `--object-format=${idHash(commit.length)}`, dir], {
            env: own,
          });
          // `git init` sets `symlinks` for the file system it runs on, as for a new clone. `ignoreCase` is that of `cwd`,
          // which can be on another volume than the temporary directory. A path such as `git~1` that the commit holds is on
          // disk already, written by the checkout.
          const ignoreCase = `ignoreCase = ${!tellsLetterCaseApart(cwd)}`;
          appendFileSync(
            join(dir, "config"),
            `[core]\n\tattributesFile = ${devNull}\n\tprotectNTFS = false\n\tprotectHFS = false\n\t${ignoreCase}\n`,
          );
          made = true;
        }
        const at = { ...own, GIT_DIR: dir, GIT_WORK_TREE: work, GIT_OBJECT_DIRECTORY: objects };
        const index = { ...at, GIT_INDEX_FILE: join(scratch, name) };
        run(["read-tree", treeish], { env: index });
        indexes.set(name, index);
        return index;
      };
      /** Each entry of the listing of `treeish` that is a file, by its mode, id and path: `<mode> <type> <id>\t<path>`. */
      const eachFile = (each: (mode: string, id: string, path: Buffer) => void, treeish = commit): void => {
        eachRecord(cwd, [...listing, treeish], { env: read }, (entry) => {
          const tab = entry.indexOf(0x09);
          const [mode = "", type, id = ""] = entry.subarray(0, tab).toString("latin1").split(" ");
          // A submodule's commit, whose files are its repository's.
          if (type === "blob") each(mode, id, entry.subarray(tab + 1));
        });
      };
      // Attributes are read only where a `.gitattributes` of the commit names a filter that counts.
      const attributeFiles: string[] = [];
      const attributePaths = new Set<string>();
      eachFile((_, id, path) => {
        if (!isAttributesFile(path)) return;
        attributeFiles.push(id);
        attributePaths.add(path.toString("latin1"));
      });
      let namesFilter = false;
      let namesLfs = false;
      /** Each object of `ids` as `git cat-file --batch` gives it: a missing one, which nothing fetches, too. */
      const contentsOf = (ids: readonly string[], each: (object: BatchObject) => void): void => {
        if (ids.length > 0)
          eachObject(cwd, [...gitArgs, "cat-file", "--batch"], { env: read, input: lines(ids) }, each);
      };
      provide(attributeFiles);
      contentsOf(attributeFiles, (object) => {
        if (object.content?.includes("filter") === true) namesFilter = true;
        if (object.content?.includes(LFS) === true) namesLfs = true;
      });
      // The filters whose files a run cannot change unseen: git-crypt's.
      const crypts = new Set<string>();
      for (const key of Object.keys(conversions.filters)) {
        const name = filterKey(key)?.name ?? "";
        if (isGitCrypt(name) && smudges(conversions.filters, name)) crypts.add(name);
      }
      const names = (path: Buffer): string => path.toString("latin1");
      const ids = new Map<string, string>();
      // The filter the commit's own `.gitattributes` give each regular file that is there, by its path as latin1.
      const filterOf = new Map<string, string>();
      // Each file in Git LFS whose blob is a pointer: the blob's size and the pointer.
      const inLfs = new Map<string, { size: number; pointer: LfsPointer }>();
      // Each file under git-crypt whose blob is not the one `before` holds there: the run changed or added it.
      const changed = new Set<string>();
      if ((namesFilter && (namesLfs || record || Object.keys(conversions.files).length > 0)) || crypts.size > 0) {
        const regular: Buffer[] = [];
        eachFile((mode, id, path) => {
          if ((mode === "100644" || mode === "100755") && lstatIfPresent(within(cwd, path)) !== undefined) {
            regular.push(path);
            ids.set(names(path), id);
          }
        });
        /** Calls `each` with every path of `paths` to which the attributes of the index `at` give a filter, and its name. */
        const eachFilter = (
          at: () => NodeJS.ProcessEnv,
          paths: readonly Buffer[],
          each: (path: Buffer, filter: string) => void,
        ): void => {
          if (paths.length === 0) return;
          const attributes = ["check-attr", "--cached", "-z", "--stdin", "filter"];
          eachAttribute(work, attributes, { env: at(), input: records(paths) }, (path, value) => {
            const filter = value.toString("utf8");
            if (!NO_FILTER.has(filter)) each(path, filter);
          });
        };
        const kept: Buffer[] = [];
        eachFilter(
          () => indexed("commit", commit),
          regular,
          (path, filter) => {
            filterOf.set(names(path), filter);
            if (filter === LFS_NAME) kept.push(path);
            if (crypts.has(filter)) changed.add(names(path));
          },
        );
        // Under the attributes of `before` too: a turn that takes the filter out of the commit's own has the driver commit
        // the file decrypted.
        if (crypts.size > 0) {
          eachFilter(
            () => indexed("before", before),
            regular,
            (path, filter) => {
              if (crypts.has(filter)) changed.add(names(path));
            },
          );
        }
        const candidates: Buffer[] = [];
        eachFilter(
          () => indexed("before", before),
          kept,
          (path, filter) => {
            if (filter === LFS_NAME) candidates.push(path);
          },
        );
        const candidateIds = [...new Set(candidates.map((path) => ids.get(names(path)) ?? ""))];
        const sizes = new Map<string, number>();
        provide(candidateIds);
        if (candidateIds.length > 0) {
          eachRecord(
            cwd,
            [...gitArgs, "cat-file", "--batch-check"],
            { env: read, input: lines(candidateIds) },
            (line) => {
              const [id = "", type, size] = line.toString("latin1").split(" ");
              if (type === "blob") sizes.set(id, Number(size));
            },
            0x0a,
          );
        }
        const small = candidateIds.filter((id) => (sizes.get(id) ?? Number.POSITIVE_INFINITY) <= LFS_POINTER_MAX);
        const pointers = new Map<string, LfsPointer | null>();
        contentsOf(small, (object) => {
          if (object.content !== null) pointers.set(object.id, lfsPointer(object.content));
        });
        for (const path of candidates) {
          const id = ids.get(names(path)) ?? "";
          const size = sizes.get(id);
          const pointer = pointers.get(id);
          if (size !== undefined && pointer !== undefined && pointer !== null)
            inLfs.set(names(path), { size, pointer });
        }
      }
      if (changed.size > 0) {
        eachFile((_, id, path) => {
          if (ids.get(names(path)) === id) changed.delete(names(path));
        }, before);
      }
      const differ: { path: Buffer; mode: string; id: string; onDisk: string }[] = [];
      const edited: { path: Buffer; mode: string; id: string; onDisk: string }[] = [];
      const gone: Buffer[] = [];
      /**
       * True when a directory `path` is in has a `.gitattributes` on disk that the commit holds under another name only,
       * which the file system takes for that one: a checkout reads it there once it has written it, and says nothing of it.
       */
      const readsOtherName = (path: Buffer): boolean => {
        for (let end = path.lastIndexOf(SLASH); ; end = path.lastIndexOf(SLASH, end - 1)) {
          const file = Buffer.concat([path.subarray(0, end + 1), GITATTRIBUTES]);
          if (!attributePaths.has(names(file)) && lstatIfPresent(within(cwd, file))?.isFile() === true) return true;
          if (end <= 0) return false;
        }
      };
      eachFile((mode, id, path) => {
        const at = within(cwd, path);
        const stat = lstatIfPresent(at);
        // Not there: removed after the checkout, which writes every file whatever sparse checkout is set (CORE-1342), or
        // the file system takes another path of the commit for its own. The tree git would then record names it.
        if (stat === undefined) {
          gone.push(path);
          return;
        }
        const lfs = inLfs.get(names(path));
        let onDisk: string;
        const isContent =
          lfs !== undefined && stat.isFile() && stat.size === lfs.pointer.size && holdsContent(at, lfs.pointer);
        if (isContent) {
          onDisk = id;
        } else if (lfs !== undefined && stat.isFile() && stat.size !== lfs.size) {
          // Neither the content the pointer names nor the blob: no checkout writes it.
          onDisk = "";
        } else {
          onDisk = blobIdAt(at, mode, id.length, stat);
        }
        // Keep the id of the checkout bytes, including committed conversions. A later setup may change them without
        // changing what git stages. For hydrated content we already checked the pointer's digest above.
        beforeSetup?.set(pathText(path), { mode, size: stat.size, id: onDisk, ...(isContent && { lfs: lfs.pointer }) });
        if (onDisk !== id && lfs !== undefined) onDisk = "";
        // The executable bit, which `git add` records only while `core.fileMode` is true: a turn can set it false.
        const executable = (stat.mode & 0o100) !== 0;
        if ((mode === "100644" || mode === "100755") && stat.isFile() && executable !== (mode === "100755")) {
          differ.push({ path, mode, id, onDisk: "" });
          return;
        }
        if (changed.has(names(path))) {
          edited.push({ path, mode, id, onDisk });
          return;
        }
        if (onDisk === id) {
          // The blob of a file the commit keeps in Git LFS. git writes it itself where an attribute no commit holds takes
          // the file out of Git LFS, or where one the commit holds does so on this file system alone. Also a blob that
          // lfsPointer does not take: git-lfs takes more for a pointer, such as one with no line feed at its end. One that
          // is no pointer to it either is what a clone holds too.
          const inGitLfs = givenToLfs !== undefined && !isContent && filterOf.get(names(path)) === LFS_NAME;
          if (inGitLfs && namesLfsObject(at)) {
            if (!givenToLfs.has(names(path)) || readsOtherName(path)) differ.push({ path, mode, id, onDisk: "" });
          }
          return;
        }
        const was = ownValue(conversions.files, pathText(path));
        const asBefore =
          was !== undefined && was.blob === id && was.filter === filterOf.get(names(path)) && stat.size === was.size;
        if (asBefore && holdsContent(at, { oid: was.sha256, size: was.size })) return;
        // Written under git-crypt after the record and before the first turn, by the setup command: `before` holds the
        // blob, so it is not in `changed`, and the record does not name it. It is judged as one the run changed.
        if (!record && was?.blob !== id && crypts.has(filterOf.get(names(path)) ?? "")) {
          edited.push({ path, mode, id, onDisk });
          return;
        }
        differ.push({ path, mode, id, onDisk });
      });
      /** Those of `ids` the repository does not hold, which nothing fetches. */
      const lackedOf = (ids: readonly string[]): Set<string> => {
        const lacked = new Set<string>();
        if (ids.length === 0) return lacked;
        const call = { env: read, input: lines([...new Set(ids)]) };
        eachRecord(
          cwd,
          [...gitArgs, "cat-file", "--batch-check"],
          call,
          (line) => {
            const [id = "", type] = line.toString("latin1").split(" ");
            if (type === "missing") lacked.add(id);
          },
          0x0a,
        );
        return lacked;
      };
      /**
       * Those of `files` that git writes otherwise from the commit alone, with `filters`. git writes each to a temporary
       * file of its own, not at its path: of two paths the file system takes for one, the last would be written over the
       * first, and both would be compared with it (CORE-1372).
       */
      const writtenOtherwise = <File extends { path: Buffer; mode: string; id: string; onDisk: string }>(
        files: readonly File[],
        filters: Readonly<Record<string, string>> = {},
      ): File[] => {
        // A partial clone may lack the blob of a file something else wrote there: git cannot write it, so it differs.
        const ids = files.flatMap(({ onDisk, id }) => (onDisk === "" ? [] : [id]));
        provide(ids);
        const lacked = lackedOf(ids);
        // git converts no symbolic link: one that differs from its blob is not the commit's.
        const written = files.filter(({ onDisk, id, mode }) => onDisk !== "" && mode !== "120000" && !lacked.has(id));
        const temporary = new Map<string, Buffer>();
        if (written.length > 0) {
          const checkout = ["checkout-index", "--temp", "-z", "--stdin"];
          const settings = withSettings(indexed("commit", commit), Object.entries(filters));
          const at = supervised(settings, "the read of what the checkout wrote");
          // Each as `<temporary file>\t<path>`.
          eachRecord(work, checkout, { env: at, input: records(written.map(({ path }) => path)) }, (entry) => {
            const tab = entry.indexOf(0x09);
            temporary.set(names(entry.subarray(tab + 1)), entry.subarray(0, tab));
          });
        }
        return files.filter(({ path, mode, id, onDisk }) => {
          const file = temporary.get(names(path));
          return file === undefined || blobIdOnDisk(within(work, file), mode, id.length) !== onDisk;
        });
      };
      // A file that git writes the same way from the commit and its own `.gitattributes` alone is the commit's.
      let converted = writtenOtherwise(differ);
      let files: Record<string, ConvertedFile> = {};
      if (record) {
        const recorded = new Map<string, ConvertedFile>();
        converted = converted.filter(({ path, id, onDisk }) => {
          const filter = filterOf.get(names(path));
          if (onDisk === "" || filter === undefined || !smudges(conversions.filters, filter)) return true;
          const held = hashFileAt(within(cwd, path), () => createHash("sha256"));
          if (held === null) return true;
          recorded.set(pathText(path), { filter, blob: id, sha256: held.digest, size: held.size });
          return false;
        });
        // Each an own entry, a path named `__proto__` included.
        files = Object.fromEntries(recorded);
      }
      // What the run changed under git-crypt: encrypted in the commit, and decrypted with the key the run started with.
      const unjudged = new Set(edited);
      if (edited.length > 0) {
        const encrypted = new Set<string>();
        contentsOf([...new Set(edited.map(({ id }) => id))], ({ id, content }) => {
          // git-crypt may leave an empty file as it is, and it holds nothing to read.
          if (content?.length === 0 || content?.subarray(0, GIT_CRYPT_HEADER.length).equals(GIT_CRYPT_HEADER)) {
            encrypted.add(id);
          }
        });
        const keyOf = ({ path }: { path: Buffer }): string | null =>
          gitCryptKey(conversions.filters, filterOf.get(names(path)) ?? "");
        const sameKey = (key: string): boolean => {
          const recorded = ownValue(conversions.keys, key);
          return recorded !== undefined && gitCryptKeyDigest(gitDir, key) === recorded;
        };
        const judged = edited.filter((file) => {
          const key = keyOf(file);
          return encrypted.has(file.id) && key !== null && sameKey(key);
        });
        if (judged.length > 0) {
          indexed("commit", commit);
          symlinkSync(join(gitDir, GIT_CRYPT_DIR), join(dir, GIT_CRYPT_DIR));
          const otherwise = new Set(writtenOtherwise(judged, conversions.filters));
          // Read again: a process left running could have put another key there meanwhile.
          for (const file of judged) {
            if (!otherwise.has(file) && sameKey(keyOf(file) ?? "")) unjudged.delete(file);
          }
        }
      }
      const paths = (of: Iterable<{ path: Buffer }>): string[] => [...of].map(({ path }) => pathText(path)).sort();
      const filters = new Map<string, string>();
      if (record) {
        for (const [path, filter] of filterOf) filters.set(pathText(Buffer.from(path, "latin1")), filter);
      }
      // Those the file system left out for another path of the commit: looked for only when a file is not there or is not
      // the commit's.
      const folded = new Map<string, TakenForOne>();
      const suspects = [...converted.map(({ path }) => path), ...gone];
      if (suspects.length > 0) {
        /** Calls `each` with each directory `path` is in, from the top, then `path`, up to the first that is none. */
        const eachPlace = (path: Buffer, each: (place: Buffer, id: string, isDirectory: boolean) => void): void => {
          for (let end = path.indexOf(SLASH); ; end = path.indexOf(SLASH, end + 1)) {
            const place = end === -1 ? path : path.subarray(0, end);
            const stat = lstatIfPresent(within(cwd, place));
            if (stat === undefined) return;
            each(place, `${stat.dev}:${stat.ino}`, stat.isDirectory());
            if (end === -1 || !stat.isDirectory()) return;
          }
        };
        // What is there in place of each, by its id: at its path, or a file or a link at that of a directory it is in.
        const inPlace = new Map<string, { place: Buffer; id: string }>();
        for (const path of suspects) {
          eachPlace(path, (place, id, isDirectory) => {
            if (place.length === path.length || !isDirectory) inPlace.set(names(path), { place, id });
          });
        }
        const theirs = new Map([...inPlace.values()].map(({ id }) => [id, ""]));
        const notTheirs = new Set([...suspects, ...[...unjudged].map(({ path }) => path)].map(names));
        eachFile((_mode, _id, path) => {
          if (notTheirs.has(names(path))) return;
          eachPlace(path, (place, id) => {
            if (theirs.get(id) === "") theirs.set(id, pathText(place));
          });
        });
        for (const path of suspects) {
          const { place, id } = inPlace.get(names(path)) ?? { place: path, id: "" };
          const other = theirs.get(id) ?? "";
          if (other !== "") folded.set(pathText(path), [pathText(place), other]);
        }
      }
      return { converted: paths(converted), folded, filters, edited: paths(unjudged), files };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  };
  /**
   * The files of `treeish`, a commit or a tree, that the submodule checked out at `dir`, whose git directory is
   * `repository`, holds otherwise than `treeish` does (readBack). Only the `.gitattributes` of `treeish` say which are in
   * Git LFS: those of an earlier commit count for the superproject because pharn-guard judges its change, and it reads
   * nothing inside a submodule. No converted file or key is recorded for a submodule, so none but Git LFS explains one.
   * With `givenToLfs`, the files that the git that just checked `treeish` out there gave to git-lfs (inLfsAtCheckout), the
   * pointer of any other file in Git LFS of `treeish` counts too: `info/attributes` of `repository`, which a turn can
   * write, takes one out, and its pointer would be there for the gate alone (CORE-1602).
   */
  const submoduleReadBack = (
    dir: string,
    repository: string,
    treeish: string,
    objects?: string,
    givenToLfs?: ReadonlySet<string>,
  ): Otherwise => {
    const found = objects ?? objectsOf(dir);
    const reads = { ...withoutFetch(worktreeEnv(env)), GIT_OBJECT_DIRECTORY: found };
    const provide = (ids: readonly string[]): void => hold(dir, objects, { ids });
    const request = { gitDir: repository, commit: treeish, before: treeish, reads, objects: found, provide };
    return readBack(dir, { ...request, conversions: NO_CONVERSIONS, ...(givenToLfs && { givenToLfs }) });
  };
  /**
   * The paths the index of the submodule checked out at `dir` and `treeish`, its commit's tree, do not both hold: one git
   * tracks there that the tree does not hold and that is on disk, and one the tree holds that git neither tracks there nor
   * has on disk. A checkout of `treeish` leaves none. One that read another tree under an id of its trees adds a file or
   * leaves one out, and git shows no change after it (CORE-1383). A file that something else removed is still tracked.
   */
  const trackedOtherwise = (dir: string, treeish: string, objects?: string): string[] => {
    const committed = new Set<string>();
    const listing = ["ls-tree", "-r", "-z", "--name-only", "--full-tree", treeish];
    eachRecord(dir, listing, { env: readingFrom(objects) }, (path) => {
      committed.add(path.toString("latin1"));
    });
    // A set: an unmerged path is listed once per stage. Not from `objects`: a sparse index names a directory by a tree the
    // copy may lack, one the setup command changed there, and git then leaves its files out and exits 0.
    const tracked = new Set<string>();
    eachRecord(dir, ["ls-files", "-z", "--full-name", "--cached", "--", ALL_PATHS], { env }, (path) => {
      tracked.add(path.toString("latin1"));
    });
    const isThere = (name: string): boolean => lstatIfPresent(within(dir, Buffer.from(name, "latin1"))) !== undefined;
    const paths = [
      ...[...tracked].filter((name) => !committed.has(name) && isThere(name)),
      ...[...committed].filter((name) => !tracked.has(name) && !isThere(name)),
    ];
    return paths.map((name) => pathText(Buffer.from(name, "latin1"))).sort();
  };
  /**
   * An id of what is at `path`, a file git tracks: for a regular file its content and its executable bit, the one git
   * records. The others follow the umask of the shell that ran `run` or `answer`.
   */
  const trackedId = (path: string): string => {
    const stat = lstatIfPresent(pathBytes(path));
    if (stat?.isFile() !== true) return filesId(path) ?? "";
    const held = hashFileAt(pathBytes(path), () => createHash("sha1"));
    return `${(stat.mode & 0o100) === 0 ? "f" : "x"}:${held?.digest ?? ""}`;
  };
  /**
   * The checked-out submodules `treeish` records whose files are not on disk as the commit recorded for them holds them,
   * at any depth, each as its path with `prefix` before it and an id of what they hold (`alteredSubmodules`).
   */
  const altered = (cwd: string, treeish: string, prefix: string, objects?: string): [string, string][] => {
    const found: [string, string][] = [];
    for (const { path, commit } of gitlinks(cwd, treeish, objects)) {
      const at = join(cwd, path);
      if (!isCheckedOut(at)) continue;
      const dir = startablePath(at);
      const head = treeOf(dir, "HEAD");
      if (head !== null) hold(dir, objects, { roots: [head] });
      const repository = git(dir, "rev-parse", "--absolute-git-dir");
      const files = head === null ? [] : submoduleReadBack(dir, repository, head, objects).converted;
      const tracked = head === null ? [] : trackedOtherwise(dir, head, objects);
      if (head === null || files.length + tracked.length > 0 || head !== treeOf(dir, commit)) {
        const held = records([
          ...files.flatMap((file) => [pathBytes(file), Buffer.from(trackedId(join(dir, file)))]),
          // With what it holds too: a setup command that writes and stages a file only where there is none leaves the one
          // a forged tree put there. A repository staged as a submodule by the tree of its HEAD: the files of its git
          // directory are never the same in a new clone.
          ...tracked.flatMap((file) => {
            const path = join(dir, file);
            const there = isDirectory(pathBytes(path)) ? treeOf(startablePath(path), "HEAD") : trackedId(path);
            return [pathBytes(file), Buffer.from(`tracked ${there}`)];
          }),
        ]);
        // The recorded commit first, as in `unrecorded`: the same files held against another commit are another change.
        const id = `${commit} ${head ?? "none"} ${createHash("sha1").update(held).digest("hex")}`;
        found.push([`${prefix}${path}`, id]);
      }
      if (head !== null) found.push(...altered(dir, head, `${prefix}${path}/`, objects));
    }
    return found;
  };
  /** Where the index of the work tree at `cwd` is, by the git directory that `from` names, or that is found there. */
  const indexOf = (cwd: string, from = env): string => {
    const args = ["rev-parse", "--git-path", "index"];
    return resolve(cwd, outputOf(args, spawnGit(cwd, args, { env: from })).trim());
  };
  /**
   * What puts the index of the work tree at `cwd` back as it is now, with its time, by which git knows the files it has to
   * read again.
   */
  const keepIndex = (cwd: string): (() => void) => {
    const index = indexOf(cwd);
    if (!existsSync(index)) return () => rmSync(index, { force: true });
    const held = readFileSync(index);
    const { atime, mtime } = statSync(index);
    return () => {
      writeFileSync(index, held);
      utimesSync(index, atime, mtime);
    };
  };
  /**
   * Writes the index of the work tree at `cwd`, just staged, again in a later second. git hashes a file again
   * when its time is not before the index's, in whole seconds: one a turn wrote just before its commit would be read by
   * `tree` with a filter off that ran at the commit, such as nbstripout's, so the tree would not be the commit's
   * (CORE-1393). git compares each such file, with the filters `run` gives it, before it writes. It waits a second at
   * most, and a little more for a file system whose clock is behind. `env` names the git directory, as commitAll says.
   */
  const settleIndex = async (cwd: string, env: NodeJS.ProcessEnv, run: RunStaging): Promise<void> => {
    const wait = (Math.floor(statSync(indexOf(cwd, env)).mtimeMs / 1000) + 1) * 1000 - Date.now();
    if (wait > 0) await sleep(Math.min(wait, 1000) + 20);
    await run({ args: ["update-index", "--force-write-index"] });
  };
  /**
   * The regular files that the index of the work tree at `cwd` holds otherwise than `before`, the commit a turn started
   * from, by their paths as pathText gives them. `run` runs the git that says so, with `env` when it is given.
   */
  const stagedSince = async (
    before: string,
    run: RunStaging,
    env?: NodeJS.ProcessEnv,
  ): Promise<Map<string, StagedFile>> => {
    const found = new Map<string, StagedFile>();
    // `-r` too: of a directory that a sparse index holds as one entry, git would list the directory alone (CORE-1604).
    const listing = [
      "diff-index",
      "--cached",
      "-r",
      "--raw",
      "--no-renames",
      "--no-abbrev",
      "--diff-filter=AMT",
      "-z",
      before,
    ];
    let entry = "";
    // Each file is `:<mode> <mode> <id> <id> <status>`, then its path.
    const each = (record: Buffer): void => {
      if (entry === "") {
        entry = record.toString("latin1");
        return;
      }
      const [wasMode = "", mode = "", was = "", id = ""] = entry.split(" ");
      entry = "";
      const path = pathText(record);
      if (mode.startsWith("100")) found.set(path, { path, mode, id, was: wasMode.startsWith(":100") ? was : null });
    };
    await run({ args: listing, read: (fd) => readRecords(fd, each) }, env);
    return found;
  };
  /**
   * What `use` gives, which reads the work tree at `cwd` beside its index: with an index of the driver's own at `before`,
   * the commit a turn started from, and an object directory of its own, both removed after it, and with no filter but those
   * `recorded`. So what a filter takes out of a file the turn wrote, a secret or a notebook's output, is not stored in the
   * repository. `run` runs each git, under the commit's limit; `signals` removes the directory when one stops the driver.
   */
  const besideIndex = async <T>(
    cwd: string,
    before: string,
    env: NodeJS.ProcessEnv,
    recorded: Conversions["filters"],
    run: RunStaging,
    signals: SignalHold,
    use: (reads: NodeJS.ProcessEnv) => Promise<T>,
  ): Promise<T> => {
    const scratch = mkdtempSync(join(tmpdir(), "pharn-loop-index-"));
    const remove = (): void => rmSync(scratch, { recursive: true, force: true });
    signals.cleanups.add(remove);
    try {
      const own = join(scratch, "objects");
      mkdirSync(own);
      const theirs = outputOf(FIND_OBJECTS, spawnGit(cwd, FIND_OBJECTS, { env })).replace(/\n$/, "");
      // As git reads a path there that holds a `:` or a quote.
      const quoted = `"${theirs.replace(/["\\]/g, "\\$&")}"`;
      const reads = {
        ...filtersOff(cwd, env, scratch, recorded),
        GIT_INDEX_FILE: join(scratch, "index"),
        GIT_OBJECT_DIRECTORY: own,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: [quoted, env.GIT_ALTERNATE_OBJECT_DIRECTORIES]
          .filter((path) => path !== undefined)
          .join(delimiter),
      };
      await run({ args: [...WHOLE_CHECKOUT, "read-tree", before] }, reads);
      return await use(reads);
    } finally {
      signals.cleanups.delete(remove);
      remove();
    }
  };
  /** The values of `attributes` for each of `paths`, by the index that `env` names alone, whatever is on disk. */
  const attributesIn = async (
    paths: Buffer,
    attributes: readonly string[],
    env: NodeJS.ProcessEnv,
    run: RunStaging,
  ): Promise<Map<string, string>> => {
    const given = new Map<string, string>();
    const each = (path: Buffer, value: Buffer): void => {
      const file = pathText(path);
      given.set(file, `${given.get(file) ?? ""}${value.toString("latin1")}\0`);
    };
    const args = ["check-attr", "--cached", "-z", "--stdin", ...attributes];
    await run({ args, input: paths, read: (fd) => readAttributes(fd, each) }, env);
    return given;
  };
  /** Those of `ids` whose object git-crypt encrypted, read with `env`. */
  const encryptedOf = async (ids: readonly string[], env: NodeJS.ProcessEnv, run: RunStaging): Promise<Set<string>> => {
    const encrypted = new Set<string>();
    const each = ({ id, content }: BatchObject): void => {
      if (content?.subarray(0, GIT_CRYPT_HEADER.length).equals(GIT_CRYPT_HEADER)) encrypted.add(id);
    };
    const read = (fd: number): void => readObjects(fd, each);
    if (ids.length > 0) await run({ args: ["cat-file", "--batch"], input: lines(ids), read }, env);
    return encrypted;
  };
  /**
   * The files on disk at `cwd` that a filter cleans and that are the turn's: those git has to clean with their filter
   * `required`, so that none is committed as it is on disk. No filter starts here. Each with its entry in
   * the index, the one the turn staged or that of `before`, the commit the turn started from, or an empty file's when
   * neither holds it. A file is the turn's when
   * - the turn put it under the filter: the attribute `filter` that the commit's `.gitattributes` give it is another than
   *   those of `before` give it, or the filter is one of `setUp`, which the turn set up. Whatever git makes of its stat, so
   *   that the answer does not depend on the clock (CORE-1614). Not one that `before` holds encrypted for git-crypt, and
   *   the turn left as it was: it would be encrypted twice;
   * - its content, read with no filter, is not what `before` holds, or `before` does not hold it. Not for a filter the
   *   run recorded: that one is `required` when git stages the file;
   * - the turn staged or committed it (`own`), and its filter is one the run recorded, or git-crypt while `before` holds the
   *   file in plaintext: what the turn encrypted is not put back.
   * One off the disk that the index marks skip-worktree is in the commit all the same, so it counts too, by what the index
   * holds in place of what is on disk (CORE-1604). Not one git-crypt encrypted already: it would be encrypted twice.
   * `cleaning` are the filters git's configuration cleans with, true for each that `env` requires, one the run recorded.
   */
  const turnsFiles = async (
    cwd: string,
    before: string,
    env: NodeJS.ProcessEnv,
    { cleaning, setUp, off }: Cleaning,
    own: ReadonlyMap<string, StagedFile>,
    run: RunStaging,
    signals: SignalHold,
  ): Promise<TurnsFile[]> => {
    for (const call of unmarking(cwd, env)) await run(call, off);
    const named = new Set(own.keys());
    const rules: Buffer[] = [];
    const changed = (fd: number): void => readRecords(fd, (path) => void named.add(pathText(path)));
    await run({ args: ["diff-files", "--ignore-submodules=all", "--name-only", "-z"], read: changed }, off);
    // Under the commit's limit, as each git here that reads the turn's `.gitignore` and `.gitattributes`: one can be a FIFO
    // (CORE-1606).
    const unlisted = (fd: number): void =>
      readRecords(fd, (path) => {
        named.add(pathText(path));
        if (/(?:^|\/)\.gitattributes$/.test(path.toString("latin1"))) rules.push(path);
      });
    await run({ args: ["ls-files", "--others", "--exclude-standard", "-z"], read: unlisted }, off);
    const attributed = ["diff-index", "--ignore-submodules=all", "--name-only", "-z", before, "--", ATTRIBUTES_FILES];
    await run({ args: attributed, read: (fd) => readRecords(fd, (path) => rules.push(path)) }, off);
    const changedOnes = new Set(named);
    // Which files a filter covers can be others than before: each file is asked for then, changed or not.
    if (rules.length > 0 || setUp.size > 0) {
      eachRecord(cwd, ["ls-files", "-z"], { env }, (path) => void named.add(pathText(path)));
    }
    const onDiskAt = workTreeStats(cwd);
    const covered = new Map<string, string>();
    const unnamed = new Set<string>();
    // The regular files still marked skip-worktree: those that are off the disk (unmarking).
    const leftOut = new Set<string>();
    eachRecord(cwd, ["ls-files", "-v", "--stage", "-z"], { env }, (entry) => {
      // `<tag> <mode> <id> <stage>\t<path>`.
      if (/^S 100/.test(entry.subarray(0, 5).toString("latin1"))) {
        leftOut.add(pathText(entry.subarray(entry.indexOf(0x09) + 1)));
      }
    });
    // Off the disk, only one marked skip-worktree is in the commit all the same. No filter cleans a link.
    const isCommitted = (path: Buffer): boolean => onDiskAt(path)?.isFile() ?? leftOut.has(pathText(path));
    const given = new Map<string, string>();
    const input = records([...named].map(pathBytes));
    const cover = (path: Buffer, value: Buffer): void => {
      const name = value.toString("utf8");
      given.set(pathText(path), `${value.toString("latin1")}\0`);
      if (!cleaning.has(name) || !isCommitted(path)) return;
      covered.set(pathText(path), name);
      if (!isUtf8(value)) unnamed.add(pathText(path));
    };
    const filterOf = ["check-attr", "-z", "--stdin", "filter"];
    await run({ args: filterOf, input, read: (fd) => readAttributes(fd, cover) }, env);
    // git cleans by the `.gitattributes` on disk, one it ignores included, which the commit does not hold (CORE-1604).
    const asked = [...given.keys()];
    const indexed = rules.length > 0 ? null : await attributesIn(input, ["filter"], env, run);
    const doubtful = indexed === null ? asked : asked.filter((path) => indexed.get(path) !== given.get(path));
    const isRecorded = (path: string): boolean => cleaning.get(covered.get(path) ?? "") === true;
    const mayBeTurns = (path: string): boolean => rules.length > 0 || !isRecorded(path) || own.has(path);
    if (doubtful.length === 0 && ![...covered.keys()].some(mayBeTurns)) return [];
    return besideIndex(cwd, before, env, {}, run, signals, async (reads) => {
      const was = new Map<string, IndexEntry>();
      eachRecord(cwd, ["ls-files", "--stage", "-z"], { env: reads }, (entry) => {
        const tab = entry.indexOf(0x09);
        const [mode = "", id = ""] = entry.subarray(0, tab).toString("latin1").split(" ");
        const path = pathText(entry.subarray(tab + 1));
        if (mode.startsWith("100") && covered.has(path)) was.set(path, { path, mode, id });
      });
      const paths = records([...new Set([...covered.keys(), ...doubtful])].map(pathBytes));
      const then = await attributesIn(paths, ["filter"], reads, run);
      // As the commit will hold them: one off the disk is gone, unless the index marks it skip-worktree.
      const there = rules.filter((path) => onDiskAt(path) !== undefined);
      const gone = new Set(rules.filter((path) => onDiskAt(path) === undefined).map(pathText));
      const kept: Buffer[] = [];
      if (gone.size > 0) {
        eachRecord(cwd, ["ls-files", "-v", "--stage", "-z"], { env }, (entry) => {
          const tab = entry.indexOf(0x09);
          const path = pathText(entry.subarray(tab + 1));
          const [tag, mode = "", id = ""] = entry.subarray(0, tab).toString("latin1").split(" ");
          if (tag === "S" && gone.delete(path)) kept.push(indexRecord(path, mode, id));
        });
      }
      const update = (args: string[], input: readonly Buffer[]): Promise<void> =>
        input.length === 0 ? Promise.resolve() : run({ args: ["update-index", ...args], input: records(input) }, reads);
      // `--remove` and `--replace` for a rule that is a directory now, or is in one where `before` holds a file.
      await update(["--add", "--remove", "--replace", "-z", "--stdin"], there);
      await update(["--force-remove", "-z", "--stdin"], [...gone].map(pathBytes));
      await update(["-z", "--index-info"], kept);
      const now = rules.length === 0 ? then : await attributesIn(paths, ["filter"], reads, run);
      const others = doubtful.filter((path) => {
        const name = Buffer.from((now.get(path) ?? "").slice(0, -1), "latin1").toString("utf8");
        const isIts = changedOnes.has(path) || then.get(path) !== now.get(path);
        return isIts && cleaning.has(name) && now.get(path) !== given.get(path) && isCommitted(pathBytes(path));
      });
      if (others.length > 0) {
        const held = new Set<string>();
        eachRecord(cwd, ["ls-files", "-z", "--", ATTRIBUTES_FILES], { env: reads }, (path) => {
          held.add(pathText(path));
        });
        for (const path of others) {
          for (let end = path.lastIndexOf("/"); ; end = path.lastIndexOf("/", end - 1)) {
            const at = `${path.slice(0, end + 1)}.gitattributes`;
            const isThere = lstatIfPresent(within(cwd, pathBytes(at))) !== undefined;
            if (isThere && !held.has(at)) throw new Error(hiddenRulesMessage(path, at));
            if (end <= 0) break;
          }
        }
      }
      const isPut = (path: string): boolean => setUp.has(covered.get(path) ?? "") || then.get(path) !== now.get(path);
      // What a file holds decides nothing for one the turn put under a filter, unless that is git-crypt, nor for one of a
      // recorded filter.
      const compared = [...covered.keys()].filter(
        (path) =>
          was.has(path) &&
          !leftOut.has(path) &&
          (isPut(path) ? isGitCrypt(covered.get(path) ?? "") : !isRecorded(path)),
      );
      await update(["-z", "--stdin"], compared.map(pathBytes));
      const onDisk = await stagedSince(before, run, reads);
      const isAsBefore = (path: string): boolean => {
        const file = (leftOut.has(path) ? own : onDisk).get(path);
        return was.has(path) && (file === undefined || file.id === file.was);
      };
      const secrets = compared.filter((path) => isGitCrypt(covered.get(path) ?? "") && isAsBefore(path));
      const idBefore = (path: string): string => was.get(path)?.id ?? "";
      const absent = [...covered].filter(([path, name]) => leftOut.has(path) && isGitCrypt(name)).map(([path]) => path);
      const idStaged = (path: string): string => own.get(path)?.id ?? idBefore(path);
      const encrypted = await encryptedOf([...secrets.map(idBefore), ...absent.map(idStaged)], reads, run);
      const isTurns = (path: string): boolean => {
        if (leftOut.has(path) && encrypted.has(idStaged(path))) return false;
        // Not compared above, so nothing here says that it is as before.
        if (!isPut(path) && isRecorded(path)) return own.has(path);
        const isSecret = isGitCrypt(covered.get(path) ?? "") && isAsBefore(path);
        if (isSecret && encrypted.has(idBefore(path))) return false;
        return isPut(path) || !isAsBefore(path) || (isSecret && own.has(path));
      };
      const turns = [...covered.keys()].filter(isTurns);
      const odd = turns.find((path) => unnamed.has(path));
      if (odd !== undefined) {
        throw new Error(`${odd}: its filter's name is not UTF-8, so git cannot be told to require it`);
      }
      // An empty file stands in the index for one that neither holds. Written, so that an index a killed driver leaves
      // names no object that is not there.
      const isNew = turns.some((path) => !own.has(path) && !was.has(path));
      const empty = isNew ? git(cwd, "hash-object", "-w", "--no-filters", devNull) : "";
      const entry = (path: string): IndexEntry => own.get(path) ?? was.get(path) ?? { path, mode: "100644", id: empty };
      return turns.map((path) => ({ ...entry(path), leftOut: leftOut.has(path) }));
    });
  };
  /**
   * Stages every change in the work tree at `cwd`, as `staging` says, and has git clean each file that is the turn's
   * (turnsFiles) once, with its filter `required`: where one fails git fails too, and names the file (CORE-1546). Those are
   * hidden from the gits that stage the rest, so none of them is staged or stored as it is on disk, a filter that fails
   * stops at the first, and what a filter writes beside a file is not staged. A filter that fails on a file the turn left
   * alone stops nothing: `env` requires none but those the run recorded (CORE-1614). What `leftAlone` gives, of the files the
   * index then holds otherwise than `before`, is put back. A file of the turn's that is off the disk is written there first,
   * as the index holds it; when its filter changes what the turn had staged of it, this throws, since nothing shows whether
   * that was converted (CORE-1604). `run` runs each git that reads the files, with `env` or the one it is given. `settled` is
   * true when it left the index as settleIndex does; `own` are the paths turnsFiles gave.
   */
  const stageTurn = async (
    cwd: string,
    before: string,
    env: NodeJS.ProcessEnv,
    filters: Cleaning,
    leftAlone: (changed: ReadonlyMap<string, StagedFile>) => Promise<IndexEntry[]>,
    run: RunStaging,
    signals: SignalHold,
  ): Promise<{ settled: boolean; own: ReadonlySet<string> }> => {
    const { cleaning, off } = filters;
    const staged = cleaning.size === 0 ? new Map<string, StagedFile>() : await stagedSince(before, run);
    let turns = cleaning.size === 0 ? [] : await turnsFiles(cwd, before, env, filters, staged, run, signals);
    const own = new Set(turns.map(({ path }) => path));
    // Without their stat, so that git reads each one again.
    const write = (entries: readonly IndexEntry[], from = env): Promise<void> => {
      const input = records(entries.map(({ path, mode, id }) => indexRecord(path, mode, id)));
      return entries.length === 0
        ? Promise.resolve()
        : run({ args: ["update-index", "-z", "--index-info"], input }, from);
    };
    // git may read a file the turn left alone whenever it writes the index. So no git starts a filter before `git add
    // --all`, which lists the files first: it would stage a file that a filter had written by then.
    await write(turns, off);
    const hidden = turns.map(({ path }) => pathBytes(path));
    for (const call of staging(cwd, env, hidden)) await run(call, call.args[0] === "update-index" ? off : env);
    if (cleaning.size === 0) return { settled: false, own };
    if (turns.some(({ leftOut }) => leftOut)) {
      // Where the turn left a file or a link in place of a directory one was in, `git add` staged that and dropped the one:
      // written again, it would take what the turn left out of the commit and off the disk.
      const held = new Set<string>();
      eachRecord(cwd, ["ls-files", "-z"], { env }, (path) => void held.add(pathText(path)));
      turns = turns.filter(({ path, leftOut }) => !leftOut || held.has(path));
    }
    const rest = [...cleaning.values()].includes(false)
      ? await stagedSince(before, run)
      : new Map<string, StagedFile>();
    for (const { path } of turns) rest.delete(path);
    const alone = await leftAlone(rest);
    for (const { path } of alone) rest.delete(path);
    // Should git have staged one more that such a filter covers, it is cleaned with it required too.
    const input = records([...rest.keys()].map(pathBytes));
    if (rest.size > 0) {
      const more = (path: Buffer, value: Buffer): void => {
        const file = rest.get(pathText(path));
        if (file === undefined || cleaning.get(value.toString("utf8")) !== false) return;
        if (lstatIfPresent(within(cwd, path)) !== undefined) turns.push({ ...file, leftOut: false });
      };
      const filterOf = ["check-attr", "-z", "--stdin", "filter"];
      await run({ args: filterOf, input, read: (fd) => readAttributes(fd, more) }, env);
    }
    await write([...alone, ...turns]);
    if (turns.length === 0) return { settled: false, own };
    // What the turn left off the disk is there as the index holds it when git cleans the rest: no filter writes it.
    const absent = turns.filter(({ leftOut }) => leftOut);
    if (absent.length > 0) {
      const input = records(absent.map(({ path }) => pathBytes(path)));
      const puts = (): Promise<void> =>
        run({ args: [...CLONE_LINE_ENDS, "checkout-index", "--force", "-z", "--stdin"], input }, off);
      try {
        await puts();
      } catch {
        // The turn can have made its directory read-only.
        await withReadOnlyOpened(cwd, puts);
      }
    }
    await settleIndex(cwd, env, run);
    // git also reads each file whose time is not before the index's whenever it writes the index, one the turn left alone
    // included, which would stop the run where its filter fails. settleIndex has just read those: none is later than this.
    utimesSync(indexOf(cwd, env), NO_FILES_TIME, NO_FILES_TIME);
    const required = [...cleaning.keys()].map((name): [string, string] => [`filter.${name}.required`, "true"]);
    const paths = records(turns.map(({ path }) => pathBytes(path)));
    const strict = { args: ["update-index", "--force-write-index", "-z", "--stdin"], input: paths };
    await run(strict, withSettings(env, required));
    // One whose content the turn staged is as its filter leaves it, or nothing says whether the filter has converted it.
    const itsOwn = absent.filter(({ path, id }) => staged.has(path) && staged.get(path)?.was !== id);
    if (itsOwn.length > 0) {
      const cleaned = await stagedSince(before, run);
      const other = itsOwn.find(({ path, id }) => cleaned.get(path)?.id !== id);
      if (other !== undefined) throw new Error(leftOutMessage(other.path));
    }
    return { settled: true, own };
  };
  /**
   * What undoes, in the index and in the work tree at `cwd`, what a clean filter writes there while a turn is committed, such
   * as a log beside the file it cleans: no turn wrote it. Left there, it would count as this turn's change, or the next
   * turn's commit would hold it (CORE-1613). Called before any filter that the run did not record starts, and what it returns
   * once every one has ended. `before` is the commit the turn started from.
   *
   * A file git tracks that the disk holds as the index does at the first call, and otherwise at the second, was written
   * meanwhile: its record goes back into the index, which `git add` may have changed. Not one of `own`, the files that
   * stageTurn had cleaned as the turn's (turnsFiles): the record can hold in plaintext what the turn asked to be encrypted.
   * Those, and a file the turn changed too, stay as they were staged. No new file of a filter's is in the index: `git add`
   * listed the files before the first filter started (stageTurn). Then the work tree gets the files of the index, and each
   * file that git would add goes, a repository of the filter's own included: one the turn made is in the index. In this
   * order, so that a `.gitignore` git tracks, which a filter wrote, hides nothing and removes nothing. What a submodule holds
   * stays, and so does a directory git sees nothing in, such as an empty one that the setup command made for the tests.
   *
   * A directory that can be read and not written is opened for it. Throws when a file stays that git would record.
   */
  const undoesWrites = async (
    cwd: string,
    before: string,
    env: NodeJS.ProcessEnv,
    recorded: Conversions["filters"],
    scratch: string,
    run: RunStaging,
  ): Promise<(own: ReadonlySet<string>) => Promise<void>> => {
    const root = lstatSync(cwd);
    const reads = filtersOff(cwd, env, scratch, recorded);
    // `staging` would clear them after the copy is made, and the copy would hide what it stages.
    for (const call of unmarking(cwd, reads)) await run(call, reads);
    const then = { ...reads, GIT_INDEX_FILE: join(scratch, "then") };
    copyIndex(indexOf(cwd), then.GIT_INDEX_FILE);
    /** What `git`, run with `from`, lists: paths, as pathText gives them. */
    const paths = async (from: NodeJS.ProcessEnv, ...args: string[]): Promise<Set<string>> => {
      const found = new Set<string>();
      await run({ args, read: (fd) => readRecords(fd, (path) => void found.add(pathText(path))) }, from);
      return found;
    };
    /** The files the disk holds otherwise than that copy, which stays as it is: each call reads them with one of its own. */
    const otherwise = async (): Promise<Set<string>> => {
      const now = { ...reads, GIT_INDEX_FILE: join(scratch, "now") };
      copyIndex(then.GIT_INDEX_FILE, now.GIT_INDEX_FILE);
      // Its stat too, so that only another content, mode or type counts.
      await run({ args: ["update-index", "-q", "--unmerged", "--refresh"] }, now);
      return paths(now, "diff-files", "--ignore-submodules=dirty", "--name-only", "-z");
    };
    const turns = await otherwise();
    return async (own) => {
      const here = lstatIfPresent(cwd);
      if (here?.ino !== root.ino || here?.dev !== root.dev) {
        throw new Error(`${cwd} was replaced while the driver committed the turn`);
      }
      // As a round's checkout: with none of the hooks and filters set meanwhile, and a git-lfs that downloads nothing. The
      // empty commit is the index: `:.lfsconfig` is what the commit will hold.
      const off = filtersOff(cwd, hooksOff(cwd, env), scratch, recorded, { commit: "" });
      const isTheirs = (path: string): boolean => !turns.has(path) && !own.has(path);
      const isRule = (path: string): boolean => /(?:^|\/)\.git(?:ignore|attributes)$/i.test(path);
      // Every `.gitignore` and `.gitattributes` that a filter wrote.
      const rules = new Set<string>();
      /**
       * The files `git add` staged otherwise by a `.gitattributes` a filter wrote, such as with other line ends, though nobody
       * wrote them. Not one git-crypt covers: it may be encrypted now, and in plaintext in the copy (cleanedAlone).
       */
      const readOtherwise = async (): Promise<Set<string>> => {
        if (![...rules].some((path) => /attributes$/i.test(path))) return new Set();
        const staged = await paths(off, "diff-index", "--cached", "--no-renames", "--name-only", "-z", before);
        const input = records([...staged].map(pathBytes));
        eachAttribute(
          cwd,
          ["check-attr", "--cached", "-z", "--stdin", "filter"],
          { env: then, input },
          (path, value) => {
            if (isGitCrypt(value.toString("utf8"))) staged.delete(pathText(path));
          },
        );
        return staged;
      };
      const clear = async (): Promise<void> => {
        // Such a file says what git lists here, and how it reads and writes a file. So once one was put back, or has gone, all
        // of it is done once more.
        const seen = new Set<string>();
        for (let again = true; again; ) {
          const written = await otherwise();
          const put = [...written].filter((path) => isTheirs(path) && isRule(path) && !seen.has(path));
          for (const path of put) rules.add(path);
          for (const path of put) seen.add(path);
          for (const path of await readOtherwise()) written.add(path);
          // The records of then go back without a stat, so that git reads each of these files again.
          const back: Buffer[] = [];
          eachRecord(cwd, ["ls-files", "--stage", "-v", "-z"], { env: then }, (entry) => {
            // `<tag> <mode> <id> <stage>\t<path>`, which --index-info takes without the tag.
            const bytes = entry.subarray(entry.indexOf(0x09) + 1);
            // One marked skip-worktree was off the disk then, or its mark would be gone. The gits below pass over it.
            const isMarked = /^[sS] (?!160000 )/.test(entry.subarray(0, 9).toString("latin1"));
            const isWritten = isMarked
              ? lstatIfPresent(within(cwd, bytes)) !== undefined
              : written.has(pathText(bytes));
            if (isWritten && isTheirs(pathText(bytes))) back.push(entry.subarray(2));
          });
          if (back.length > 0) await run({ args: ["update-index", "-z", "--index-info"], input: records(back) }, off);
          // The refresh keeps a file that was put back in the index from being written again.
          await run({ args: ["update-index", "-q", "--refresh"] }, off);
          await run({ args: [...CLONE_LINE_ENDS, "checkout-index", "--all", "--force", "--index", "--quiet"] }, off);
          const added = await paths(off, "ls-files", "--others", "--exclude-standard", "-z");
          const first = [...added].filter(isRule);
          for (const path of first) rules.add(path);
          for (const path of first.length > 0 ? first : added) {
            rmSync(within(cwd, pathBytes(path)), { recursive: true, force: true });
          }
          again = put.length > 0 || first.length > 0;
        }
      };
      try {
        await clear();
      } catch {
        try {
          await withReadOnlyOpened(cwd, clear);
        } catch (error) {
          const stay = [
            ...(await paths(off, "diff-files", "--ignore-submodules=dirty", "--name-only", "-z")),
            ...(await paths(off, "ls-files", "--others", "--exclude-standard", "-z")),
          ];
          if (stay.length > 0) throw error;
        }
      }
    };
  };
  /**
   * What goes back in the index of the work tree at `cwd`, where every change is staged: of `changed`, the files that the
   * index holds otherwise than `before`, the commit the turn started from, each that only a filter changed. The turn left
   * it as `before` holds it, and one of `filters`, which the run did not record and the turn did not set up, cleaned it, as
   * nbstripout's does a notebook committed with its outputs (CORE-1532). Each with the id it has in `before`.
   *
   * A file stays as it is cleaned when the attributes that say how git converts it (CONVERTING) are others in the index than
   * in `before`: the turn then asked for the conversion, and a secret it put under a filter that encrypts is not put back
   * in plaintext. The attributes of the index are the commit's, whatever is on disk. Both are read with those of git's
   * configuration and of `.git/info/attributes`, which are no part of the commit. A file git-crypt covers is put back
   * whenever `before` holds it encrypted, which git-crypt would encrypt twice, and never when `before` holds it in
   * plaintext, whatever put it there: an earlier turn may have set git-crypt up.
   *
   * Which files the turn left alone is read as `tree` reads the work tree, with no filter but those `recorded`, beside the
   * index (besideIndex), so line ends and `ident` make no difference, and no filter starts here.
   */
  const cleanedAlone = async (
    cwd: string,
    before: string,
    env: NodeJS.ProcessEnv,
    filters: ReadonlySet<string>,
    recorded: Conversions["filters"],
    changed: ReadonlyMap<string, StagedFile>,
    run: RunStaging,
    signals: SignalHold,
  ): Promise<IndexEntry[]> => {
    const staged = [...changed.values()].flatMap(({ path, mode, was }) => (was === null ? [] : [{ path, mode, was }]));
    if (filters.size === 0 || staged.length === 0) return [];
    const cleaned = new Set<string>();
    const crypts = new Set<string>();
    const covered = (path: Buffer, value: Buffer): void => {
      const name = value.toString("utf8");
      // Off the disk there is nothing to compare.
      if (!filters.has(name) || lstatIfPresent(within(cwd, path)) === undefined) return;
      cleaned.add(pathText(path));
      if (isGitCrypt(name)) crypts.add(pathText(path));
    };
    await run({
      args: ["check-attr", "-z", "--stdin", "filter"],
      input: records(staged.map(({ path }) => pathBytes(path))),
      read: (fd) => readAttributes(fd, covered),
    });
    if (cleaned.size === 0) return [];
    const input = records([...cleaned].map(pathBytes));
    return besideIndex(cwd, before, env, recorded, run, signals, async (reads) => {
      const then = await attributesIn(input, CONVERTING, reads, run);
      const now = await attributesIn(input, CONVERTING, env, run);
      await run({ args: ["update-index", "-z", "--stdin"], input }, reads);
      const onDisk = await stagedSince(before, run, reads);
      const isAsBefore = (path: string): boolean => {
        const file = onDisk.get(path);
        const isSame = crypts.has(path) || then.get(path) === now.get(path);
        return isSame && (file === undefined || file.id === file.was);
      };
      const alone = staged.filter(({ path }) => cleaned.has(path) && isAsBefore(path));
      const secrets = alone.filter(({ path }) => crypts.has(path)).map(({ was }) => was);
      const encrypted = await encryptedOf(secrets, reads, run);
      // With the mode it is staged with: the turn may have changed that alone.
      return alone
        .filter(({ path, was }) => !crypts.has(path) || encrypted.has(was))
        .map(({ path, mode, was }) => ({ path, mode, id: was }));
    });
  };
  /**
   * The files of `base`, just checked out in the worktree at `path`, that git would record otherwise there in the
   * environment `from`, a round's, which says which filters run. Every file is
   * hashed, into an index of its own that holds no file's stat: with the worktree's own index, as `tree` reads it, git passes over a file whose stat it
   * has, and a round may name later what this did not (CORE-1390). The base's trees are read from `copy`, an object
   * directory, when it is given.
   */
  const recordedOtherwise = (
    path: string,
    base: string,
    from: (scratch: string) => NodeJS.ProcessEnv,
    copy?: string,
  ): string[] => {
    const scratch = mkdtempSync(join(tmpdir(), "pharn-loop-index-"));
    try {
      const what = "the comparison of the checkout with the base";
      const own = { ...namesAsFound(path, from(scratch), what), GIT_INDEX_FILE: join(scratch, "index") };
      const scoped = supervised(own, what);
      const reads = copy === undefined ? scoped : withoutFetch({ ...scoped, GIT_OBJECT_DIRECTORY: copy });
      const first = [...WHOLE_CHECKOUT, "read-tree", base];
      outputOf(first, spawnGit(path, first, { env: reads }));
      stageAll(path, scoped);
      const names = ["--no-renames", "--ignore-submodules=none", "--name-only", "-z"];
      const diff = ["diff-index", "--cached", ...names, base, "--"];
      return split(outputOf(diff, spawnGit(path, diff, { env: reads, bytes: true }))).map(pathText);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  };
  /**
   * The files the index of the worktree at `path`, just checked out at `base`, and the base's trees in `copy`, an object
   * directory of the driver's own, hold differently, by path, mode or id. None, unless git read another tree for the
   * checkout under an id of the base's (CORE-1535). The index is what the checkout wrote, so a file such a tree adds is
   * named when git ignores it too.
   */
  const checkedOutOtherwise = (path: string, base: string, reads: NodeJS.ProcessEnv, copy: string): string[] => {
    const committed = new Map<string, string>();
    const trees = { env: withoutFetch({ ...reads, GIT_OBJECT_DIRECTORY: copy }) };
    // Each entry is "<mode> <type> <id>\t<path>", and in the index "<mode> <id> <stage>\t<path>".
    eachRecord(path, ["ls-tree", "-r", "-z", "--full-tree", base], trees, (entry) => {
      const tab = entry.indexOf(0x09);
      const [mode, , id] = entry.subarray(0, tab).toString("latin1").split(" ");
      committed.set(entry.toString("latin1", tab + 1), `${mode} ${id}`);
    });
    const other: string[] = [];
    eachRecord(path, ["ls-files", "--stage", "-z"], { env: reads }, (entry) => {
      const tab = entry.indexOf(0x09);
      const [mode, id] = entry.subarray(0, tab).toString("latin1").split(" ");
      const name = entry.toString("latin1", tab + 1);
      if (committed.get(name) !== `${mode} ${id}`) other.push(name);
      else committed.delete(name);
    });
    return [...new Set([...other, ...committed.keys()])].sort().map((name) => pathText(Buffer.from(name, "latin1")));
  };
  /**
   * True when `file` of the worktree at `path`, just checked out at `commit`, is not what git writes there, with the
   * worktree's own settings, from the content `commit` holds in the copy that `reads` names: no setting converted it, and
   * the checkout read another object under its id. False too when git cannot write it, and for a file with a `filter`
   * attribute: a filter need not write the same twice, so nothing follows from its output, and it is not run again here.
   */
  const isFromAnother = (path: string, commit: string, file: string, reads: NodeJS.ProcessEnv): boolean => {
    const args = [...AS_STORED, ...CLONE_LINE_ENDS, "cat-file", "--filters", `${commit}:${file}`];
    const call = { env: reads, timeout: BASE_READ_TIMEOUT_MS };
    const sha = (): Hash => createHash("sha256");
    const onDisk = hashFileAt(within(path, pathBytes(file)), sha);
    let written: ReturnType<typeof hashOpenFile> = null;
    let filtered = false;
    try {
      const attributes = ["check-attr", "-z", "--stdin", "filter"];
      eachAttribute(path, attributes, { ...call, input: records([pathBytes(file)]) }, (_, value) => {
        filtered = !NO_FILTER.has(value.toString("latin1"));
      });
      if (filtered) return false;
      eachOutput(path, args, call, (fd) => {
        written = hashOpenFile(fd, sha);
      });
    } catch {
      return false;
    }
    return onDisk !== null && onDisk.digest !== (written as { digest: string } | null)?.digest;
  };
  /**
   * What git converts in `base`, just checked out in the worktree at `path`, through the filters its own
   * `.gitattributes` name, with the settings of Git LFS and git-crypt that git's other configuration holds: what the run
   * records before its first step (CORE-1369). Throws, saying what to do, when a
   * round after an agent turn would not take that checkout as the base's: `run` refuses the base then, before an agent
   * turn is spent (CORE-1370). `quiet` is the worktree's environment with its hooks off, never the environment `run` was
   * started with, whose GIT_DIR can name the developer's checkout. The base is read from `copy`, as `addWorktree` says.
   */
  const baseConversions = (
    root: string,
    path: string,
    base: string,
    quiet: NodeJS.ProcessEnv,
    copy?: string,
  ): Conversions => {
    const ask = (...args: string[]): string => outputOf(args, spawnGit(path, args, { env: quiet })).trim();
    const gitDir = ask("rev-parse", "--absolute-git-dir");
    const commonDir = resolve(path, ask("rev-parse", "--git-common-dir"));
    const objects = copy ?? join(commonDir, "objects");
    const reads = copy === undefined ? quiet : withoutFetch({ ...quiet, GIT_OBJECT_DIRECTORY: copy });
    const provided = new Set<string>();
    /** Puts those of `ids` in the copy that no earlier call did: the read-back asks for the .gitattributes files again. */
    const provide = (ids: readonly string[]): void => {
      hold(path, copy, { ids: ids.filter((id) => !provided.has(id)) }, join(commonDir, "objects"));
      for (const id of ids) provided.add(id);
    };
    const commit = ask("rev-parse", "--verify", `${base}^{commit}`);
    const attributeFiles: string[] = [];
    eachRecord(path, ["ls-tree", "-r", "-z", "--full-tree", commit], { env: reads }, (entry) => {
      const tab = entry.indexOf(0x09);
      const [, type, id = ""] = entry.subarray(0, tab).toString("latin1").split(" ");
      if (type === "blob" && isAttributesFile(entry.subarray(tab + 1))) attributeFiles.push(id);
    });
    const names = new Set<string>();
    if (attributeFiles.length > 0) {
      provide(attributeFiles);
      eachObject(path, ["cat-file", "--batch"], { env: reads, input: lines(attributeFiles) }, ({ content }) => {
        for (const name of namedFilters(content?.toString("utf8") ?? "")) names.add(name);
      });
    }
    // The checkout `run` was started in, the repository's git directory and each of its worktrees: a turn may write them.
    const ours = { checkout: root, gitDir: commonDir, worktrees: worktrees(root) };
    // The command is recorded as it is written, so no link on its way may be one a turn can replace either.
    const isOutside = (program: string): boolean =>
      directoriesOnWay(program)?.every((dir) => isOutsideRuns(dir) && guardOf(dir, ours) === null) ?? false;
    // git looks a filter's program up in its own directory first, then on the PATH.
    const find = (named: string): string | null => {
      const inGit = `${ask("--exec-path")}/${named}`;
      const program = isAbsolute(named) ? named : isProgram(inGit) ? inGit : programOnPath(named, quiet);
      return program !== null && isOutside(program) ? program : null;
    };
    const listing = programListing(path, quiet);
    // Git LFS or git-crypt of git's other configuration is recorded though the base names neither: a turn's own
    // `.gitattributes`, or a submodule's, may, and a round runs no filter the record does not hold (CORE-1393).
    for (const name of outerNames(listing)) names.add(name);
    const filters = knownFilters([...names], listing, find);
    const digests = new Map<string, string>();
    for (const name of names) {
      const key = gitCryptKey(filters, name);
      const digest = key === null ? null : gitCryptKeyDigest(gitDir, key);
      if (key !== null && digest !== null) digests.set(key, digest);
    }
    // Each an own entry: git-crypt allows a key named `__proto__`.
    const keys = Object.fromEntries(digests);
    const conversions = { filters, files: {}, keys: {} };
    const read = { gitDir, commit, before: commit, reads, objects, conversions, record: true, provide };
    const { converted, folded, filters: by, files } = readBack(path, read);
    /** Refuses the base for the files of `paths` whose filter is one of `among`, when there are any. */
    const refuseFor = (paths: readonly string[], among: ReadonlySet<string | undefined>): void => {
      const unknown = paths.filter((file) => by.has(file) && among.has(by.get(file)));
      if (unknown.length === 0) return;
      throw new Error(
        unknownFilterMessage(
          unknown,
          unknown.map((file) => by.get(file) ?? ""),
        ),
      );
    };
    // A filter that git runs and the record leaves out is named first: its attribute is in the commit already.
    const run = new Set(configRecords(listing).map(({ key }) => filterKey(key)?.name));
    const others = converted.filter((file) => !folded.has(file));
    refuseFor(others, new Set([...run].filter((name) => name !== undefined && !smudges(filters, name))));
    const forged =
      copy === undefined
        ? []
        : others.slice(0, NAMED_AT_MOST).filter((file) => isFromAnother(path, commit, file, reads));
    if (forged.length > 0) throw new NotItsIdError(otherObjectMessage(forged));
    if (converted.length + folded.size > 0) {
      const how = ': commit it there, such as "*.bat text eol=crlf", when one converts it, and run again';
      throw new Error(writtenOtherwiseMessages({ converted, folded }, how).join("; "));
    }
    const extensions = lfsExtensions(listing);
    if (extensions.length > 0 && run.has(LFS_NAME) && [...by.values()].includes(LFS_NAME)) {
      throw new Error(lfsExtensionMessage(extensions));
    }
    const other = recordedOtherwise(path, commit, (scratch) => filtersOff(path, quiet, scratch, filters), copy);
    // A file that holds what its Git LFS pointer names is not in `converted`, and is recorded as it is when no round runs
    // the filter.
    refuseFor(other, filtersLeftOff(listing, filters));
    if (other.length > 0) throw new Error(recordedOtherwiseMessage(other));
    // git-crypt set up otherwise than `git-crypt unlock` does is in no record, nor is one of the repository's own
    // configuration that no .gitattributes of the base names. So `other` does not name a secret that the
    // base holds in plaintext under it. The driver's commit would hold it encrypted, which no turn asked for: it puts no
    // such file back (cleanedAlone). It counts whichever configuration sets it up. Neither git here starts a filter or a
    // transport, and each has a limit (CORE-1616).
    const recorded = new Set(Object.keys(filters).map((key) => filterKey(key)?.name));
    const crypts = [...cleanPrograms(listing).keys()].filter((name) => isGitCrypt(name) && !recorded.has(name));
    if (crypts.length > 0) {
      const call = { env: withoutFetch(quiet), timeout: BASE_READ_TIMEOUT_MS };
      const tracked: Buffer[] = [];
      eachRecord(path, ["ls-files", "-z"], call, (file) => {
        tracked.push(file);
      });
      const plain = new Map<string, string>();
      const attributes = ["check-attr", "-z", "--stdin", "filter"];
      eachAttribute(path, attributes, { ...call, input: records(tracked) }, (file, value) => {
        const name = value.toString("utf8");
        if (crypts.includes(name) && isPlainFile(within(path, file))) plain.set(pathText(file), name);
      });
      if (plain.size > 0) throw new Error(plainSecretMessage([...plain.keys()], [...plain.values()]));
    }
    return { filters, files, keys };
  };
  /**
   * The submodules `treeish` records, at any depth, that are checked out under `cwd` and for which `then`, a commit or a
   * tree of the same repository or null for none, records another commit or none, each as its path, its commit and its
   * git directory, an outer one before its own.
   */
  const movedSubmodules = (
    cwd: string,
    treeish: string,
    then: string | null,
    objects?: string,
  ): { path: string; commit: string; repository: string }[] => {
    const was = new Map(then === null ? [] : gitlinks(cwd, then, objects).map((link) => [link.path, link.commit]));
    return gitlinks(cwd, treeish, objects).flatMap(({ path, commit }) => {
      const at = join(cwd, path);
      const before = was.get(path);
      if (before === commit || !isCheckedOut(at)) return [];
      const dir = startablePath(at);
      // Every file of a moved one is checked out from the copy, and read back against it.
      const then = before === undefined ? null : treeOf(dir, before);
      const held = treeOf(dir, commit) !== null;
      if (held) hold(dir, objects, { roots: [commit], blobs: true });
      if (held && then !== null) hold(dir, objects, { roots: [then] });
      const below = held ? movedSubmodules(dir, commit, then, objects) : [];
      return [
        { path, commit, repository: git(dir, "rev-parse", "--absolute-git-dir") },
        ...below.map((own) => ({ ...own, path: `${path}/${own.path}` })),
      ];
    });
  };
  /**
   * Links git-crypt's directory of the repository at `root`, which holds its keys, into the git directory of the run's
   * new worktree at `path`, when there is one. git-crypt looks its key up under `git rev-parse --git-dir`, which in a
   * linked worktree is the worktree's own, so its required smudge filter would fail the checkout
   * (https://github.com/AGWA/git-crypt/issues/105). `git worktree remove` removes the link, never what it names.
   */
  const linkGitCrypt = (root: string, path: string): void => {
    const within = (option: string): string => resolve(root, git(root, "rev-parse", option), GIT_CRYPT_DIR);
    const from = [within("--git-dir"), within("--git-common-dir")].find(
      (dir) => statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true,
    );
    if (from === undefined) return;
    const inWorktree = worktreeEnv(env);
    const args = ["rev-parse", "--absolute-git-dir"];
    const to = join(outputOf(args, spawnGit(path, args, { env: inWorktree })).trim(), GIT_CRYPT_DIR);
    if (lstatIfPresent(Buffer.from(to)) === undefined) symlinkSync(from, to);
  };
  return {
    toplevel: (cwd) => git(cwd, "rev-parse", "--show-toplevel"),
    // git prints the path relative to `cwd` unless it is elsewhere. `--path-format=absolute` would do this, but git
    // before 2.31 does not know it and prints it back as a second line.
    commonDir: (cwd) => pathFrom(cwd, git(cwd, "rev-parse", "--git-common-dir")),
    worktrees,
    hasCommit: (cwd) => succeeds(cwd, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"),
    holdsCommit: (cwd, commit) =>
      spawnGit(cwd, ["cat-file", "-e", commit], { env: withoutFetch(env), stdout: "ignore" }).status === 0,
    head: (cwd, limitMs = HEAD_TIMEOUT_MS) => {
      const args = ["rev-parse", "HEAD"];
      const result = spawnGit(cwd, args, { env, timeout: limitMs });
      if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
        throw new ReadTimeLimitError(
          `git did not say in ${limitMs / 1000}s which commit HEAD names: a file it reads, such as .git/config or ` +
            "one that includes, may be a pipe",
        );
      }
      return outputOf(args, result).trim();
    },
    headRef,
    treeId: (cwd, commit) => git(cwd, "rev-parse", "--verify", `${commit}^{tree}`),
    isClean: (cwd) => {
      let clean = true;
      // Read with hooksOff all the same: GIT_OPTIONAL_LOCKS keeps status from writing the index, and a git that writes
      // it anyway runs none of the configuration's hooks.
      eachRecord(cwd, ["status", "--porcelain", "-z", "--untracked-files=all"], { env: hooksOff(cwd, env) }, () => {
        clean = false;
      });
      return clean;
    },
    tree: (cwd, { filters } = NO_CONVERSIONS, submodule = false) => tree(cwd, [], { recorded: filters, submodule }),
    treeWithout: (cwd, paths, { filters } = NO_CONVERSIONS) => tree(cwd, paths, { recorded: filters }),
    showFile: (cwd, commit, path, objects) => {
      const call = { env: { ...env, ...NO_PROMPT }, timeout: BASE_READ_TIMEOUT_MS };
      const trees = { ...call, env: { ...readingFrom(objects), ...NO_PROMPT } };
      // Whether the file is there is read from the trees: a commit or tree git cannot read throws here, and a content a
      // partial clone cannot fetch throws below, so the null means only that the path is absent or no file.
      const listing = [...AS_STORED, "--literal-pathspecs", "ls-tree", "-z", "--full-tree", commit, "--", path];
      for (const entry of split(outputOf(listing, spawnGit(cwd, listing, { ...trees, bytes: true })))) {
        const tab = entry.indexOf(0x09);
        const [, type, id = ""] = entry.subarray(0, tab).toString("latin1").split(" ");
        if (type !== "blob" || pathText(entry.subarray(tab + 1)) !== path) continue;
        const blob = ["cat-file", "blob", id];
        const content = outputOf(blob, spawnGit(cwd, blob, { ...call, bytes: true }));
        // git reads an object by the id it is stored under and does not hash it, and a turn can store one under another's
        // id (CORE-1384): the bytes that are returned are the ones hashed.
        checkBlob(id, content);
        return content.toString("utf8");
      }
      return null;
    },
    filesOf,
    changedPaths: (cwd, from, to, pathspecs, objects) => {
      if (pathspecs.length === 0) return [];
      // The empty tree's id depends on the repository's object format, so git computes it.
      const start = from ?? git(cwd, "hash-object", "-t", "tree", devNull);
      // Names come NUL-separated and untrimmed: a path may start or end with a space, or hold a line break. No external
      // diff or text conversion of the user's configuration runs; the paths are relative to the root, wherever `cwd` is.
      // A changed gitlink is named whatever `diff.ignoreSubmodules` or a submodule's `ignore` says.
      // Each pathspec as it is written, and composed as git on macOS would take it: a path stored either way matches.
      const asked = new Set(pathspecs.flatMap((pathspec) => [pathspec, pathspec.normalize("NFC")]));
      const args = [
        ...AS_STORED,
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-relative",
        "--no-renames",
        "--ignore-submodules=none",
        "--name-only",
        "-z",
        start,
        to,
        "--",
        ...asked,
      ];
      return split(outputOf(args, spawnGit(cwd, args, { env: readingFrom(objects), bytes: true }))).map(pathText);
    },
    ignoredPaths: (cwd, pathspecs) => {
      if (pathspecs.length === 0) return [];
      // `--directory` lists a directory ignored as a whole as one entry ending in "/", without reading what it holds.
      const args = [
        "ls-files",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--directory",
        "--no-empty-directory",
        "--full-name",
        "-z",
        "--",
        ...pathspecs,
      ];
      const listing = supervised(env, "the list of the files git ignores");
      return split(outputOf(args, spawnGit(cwd, args, { env: listing, bytes: true })))
        .filter((path) => path.at(-1) !== 0x2f)
        .map(pathText);
    },
    gitlinks,
    holdTrees: (cwd, objects, roots) => hold(cwd, objects, { roots }),
    directories,
    unrecordedSubmodules: (cwd, treeish, { filters } = NO_CONVERSIONS, objects) =>
      Object.fromEntries(unrecorded(cwd, treeish, "", filters, objects)),
    alteredSubmodules: (cwd, treeish, objects) => Object.fromEntries(altered(cwd, treeish, "", objects)),
    notCheckedOut: (cwd, treeish, before, leftOut = false, objects) =>
      Object.fromEntries(
        absent(
          cwd,
          treeish,
          "",
          before,
          null,
          leftOut,
          () => {
            const modules = directoryIn(git(cwd, "rev-parse", "--absolute-git-dir"), "modules");
            return { modules: modules === null ? [] : [modules], repositories: [] };
          },
          objects,
        ),
      ),
    leftOut: (cwd, beforeSetup) => {
      const missing = leftOutIn(cwd).map(pathText);
      if (beforeSetup === undefined) return missing;
      return [...new Set([...missing, ...changedSinceCheckout(cwd, beforeSetup)])];
    },
    files,
    canCommit: (cwd) => succeeds(cwd, "var", "GIT_AUTHOR_IDENT") && succeeds(cwd, "var", "GIT_COMMITTER_IDENT"),
    addWorktree: (root, path, branch, base, limitMs = WORKTREE_CHECKOUT_TIMEOUT_MS, copy) => {
      mkdirSync(dirname(path), { recursive: true, mode: DIR_MODE });
      const quiet = hooksOff(root, env);
      const ref = `refs/heads/${branch}`;
      // A branch of that name already there is not this call's: git refuses it before it makes anything, and it is kept.
      const ours = commitOf(root, ref) === null;
      try {
        write(root, quiet, "worktree", "add", "--quiet", "--no-checkout", "-b", branch, path, base);
        // The checkout `worktree add` would make, with the hooks off that only the new worktree's configuration names,
        // such as one an `includeIf "onbranch:..."` includes. In the worktree's environment: GIT_DIR or GIT_WORK_TREE
        // naming the checkout would make the reset act on the checkout. Every file of the base, though git copies the
        // checkout's sparse checkout to the new worktree: the entry round judges the files every later round does, and a
        // partial clone fetches what the sparse checkout left out now, before any agent turn.
        // With no password asked for, and a time limit: a partial clone's fetch from a remote that does not answer would
        // otherwise hold `run` forever.
        const inWorktree = worktreeEnv(env);
        try {
          linkGitCrypt(root, path);
          const args = [...WHOLE_CHECKOUT, ...CLONE_LINE_ENDS, "reset", "--hard", "--quiet", "--no-recurse-submodules"];
          const call = { env: hooksOff(path, { ...inWorktree, ...NO_PROMPT }), timeout: limitMs };
          const checkout = spawnGit(path, args, call);
          if ((checkout.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
            throw new Error(
              `the checkout of the base was killed at its limit of ${limitMs / 1000}s: in a partial clone git fetches ` +
                "the files a sparse checkout leaves out from your remote, and the fetch did not end",
            );
          }
          outputOf(args, checkout);
          // Read back as each round reads its own checkout, so that a base no round would take is refused here.
          const reads = hooksOff(path, inWorktree);
          const other = copy === undefined ? [] : checkedOutOtherwise(path, base, reads, copy);
          if (other.length > 0) throw new NotItsIdError(otherTreesMessage(other));
          return baseConversions(root, path, base, reads, copy);
        } catch (error) {
          spawnGit(root, ["worktree", "remove", "--force", path], { env: quiet, stdout: "ignore" });
          throw error;
        }
      } catch (error) {
        // No branch to undo: one that was there before, or none, when git failed before it created it.
        if (!ours || commitOf(root, ref) === null) throw error;
        // git creates the branch before the worktree, and keeps it when the worktree then fails, such as on a path
        // already there; and a checkout that fails, such as on a required smudge filter that exits 1 or a file name the
        // file system refuses, has its worktree removed above and leaves the branch too. With no state, no `clean` could
        // find it, so it is deleted here: only from `base`, and only once no worktree has it checked out.
        const said = (error instanceof Error ? error.message : String(error)).trimEnd();
        try {
          const holder = worktreeRecords(root).find((lines) => lines.includes(`branch ${ref}`));
          if (holder !== undefined) {
            throw new Error(`git still records the worktree ${holder[0]?.slice("worktree ".length)} on it`);
          }
          deleteBranch(root, branch, base);
        } catch (undo) {
          const why = (undo instanceof Error ? undo.message : String(undo)).trimEnd();
          throw new Error(`${said}; the branch ${branch} is kept: ${why}`);
        }
        throw error;
      }
    },
    cleanPrograms: (cwd) => cleanPrograms(programListing(cwd, env)),
    unlisted: async (cwd, limitMs = filtersLimitMs) => {
      const reads = supervised(formsAsFound(cwd, hooksOff(cwd, env)), "the look at the work tree before a turn");
      return new Set(unlistedAt(cwd, reads, limitMs).map(pathText));
    },
    commitAll: holding<Parameters<Git["commitAll"]>>(async (signals, ...given) => {
      const [
        cwd,
        message,
        { filters } = NO_CONVERSIONS,
        before = "HEAD",
        limitMs = COMMIT_TIMEOUT_MS,
        programs,
        place,
        known = NO_NAMES,
        ledTo = [],
      ] = given;
      // The recorded filters run as they were before the first step, whatever the turn made of them: one it unset would
      // leave a file the base keeps encrypted, or a file of Git LFS, in the commit as it is on disk (CORE-1369).
      // Each git of the commit is told its git directory and its work tree: a filter runs meanwhile, and a `core.worktree` it
      // wrote would have the next one read, or write, the files of another work tree, such as a person's checkout (CORE-1613).
      // It is the run's own, though a turn had the worktree's `.git` name a person's: the driver writes HEAD there (CORE-1643).
      // The limit holds for the gits that start no program too, but for those that list the index or read settings: a turn can
      // put a FIFO where git opens a ref or a reflog. Past it SIGTERM ends one first, so git removes its locks.
      const deadline = performance.now() + limitMs;
      const ask = async (
        from: NodeJS.ProcessEnv,
        args: readonly string[],
        { at = cwd, none, input, until = deadline }: { at?: string; none?: true; input?: Buffer; until?: number } = {},
      ): Promise<string> =>
        String(await printedBy(at, { args, none, input }, { env: from, deadline: until, limitMs, signals })).replace(
          /\n$/,
          "",
        );
      // The refs as a git at the repository reads them, not at the worktree, which may have some of its own.
      const root = place?.root ?? cwd;
      const listWorktrees = async () => recordsOf(await ask(env, WORKTREES, { at: root }));
      const common = pathFrom(root, await ask(env, COMMON_DIR, { at: root }));
      const gitDir =
        place === undefined
          ? await ask(env, GIT_DIR)
          : runGitDir(root, cwd, { worktrees: await listWorktrees(), common }).gitDir;
      const own = { ...hooksOff(cwd, env), GIT_DIR: gitDir, GIT_WORK_TREE: resolve(cwd) };
      // Under the limit too: a turn can put a FIFO where git reads a `.gitignore` for this.
      const named = formsAsFound(cwd, own);
      const unlisted = split(await printedBy(cwd, { args: UNLISTED }, { env: named, deadline, limitMs, signals }));
      const quiet = withSettings(
        casesAsFound(cwd, named, () => unlisted),
        Object.entries(filters),
      );
      // HEAD says which commit the turn built on, and no more: the branch that moves is the run's, by its name, and from where
      // it is before any filter runs (CORE-1643).
      const on = await ask(quiet, HEAD_REF, { none: true });
      const ref = place === undefined ? on || "HEAD" : `refs/heads/${place.branch}`;
      const parent = await ask(quiet, commitNamed("HEAD"), { none: true });
      if (parent === "") {
        const why = `HEAD of the run's worktree names no commit${on === "" ? "" : `: it is on ${on}, which has none`}`;
        throw new Error(why, { cause: why });
      }
      const from = (await ask(quiet, commitNamed(ref), { none: true })) || "0".repeat(parent.length);
      // Every filter git's configuration defines runs here, one an agent turn set or changed included, and any git that
      // reads a file or writes the index may start one. So each of them goes through runGit, all under one limit: what a
      // filter leaves running is killed before the round, as what the turn itself left is (CORE-1379, CORE-1546).
      const listing = programListing(cwd, quiet);
      const recorded = new Set(Object.keys(filters).map((key) => filterKey(key)?.name));
      // git stops at the first file a `required` filter fails on, also at one the turn left alone, which it reads again when
      // its time is not before the index's (CORE-1614). So only the recorded ones are required in these gits: stageTurn has
      // git clean the turn's own files apart, with their filter required.
      const cleaning = new Map(
        [...cleaningFilters(listing)].map(([name, required]) => [name, required && recorded.has(name)]),
      );
      const others = [...cleaning.keys()].filter((name) => !recorded.has(name));
      const lenient = withSettings(
        quiet,
        others.map((name) => [`filter.${name}.required`, "false"]),
      );
      // What one leaves in another process group or session is told by a mark they share (CORE-1533).
      const mark = await newMark();
      // A turn that is not committed leaves the index as the turn did: nothing the driver staged is there for a person's
      // next commit in the worktree.
      const putBack = keepIndex(cwd);
      // Between two of them too, a signal stops the driver.
      const killsLeft = (): void => killLeft(mark);
      signals.cleanups.add(killsLeft);
      signals.cleanups.add(putBack);
      const run: RunStaging = (call, from = lenient) =>
        runGit(cwd, call, { env: from, deadline, limitMs, signals, mark });
      // Git LFS and git-crypt write nothing there, so a run with no other filter does nothing more.
      const scratch = others.length > 0 ? mkdtempSync(join(tmpdir(), "pharn-loop-commit-")) : null;
      const remove = (): void => {
        if (scratch !== null) rmSync(scratch, { recursive: true, force: true });
      };
      signals.cleanups.add(remove);
      try {
        const otherwise = namedOtherwise(cwd, quiet, unlisted);
        const held = new Set<string>();
        for (const commit of otherwise.files.length > 0 ? new Set([parent, before]) : []) {
          const args = ["ls-tree", "-r", "-t", "-z", "--name-only", "--full-tree", commit];
          eachRecord(cwd, args, { env: quiet }, (path) => void held.add(pathText(path)));
        }
        const renames = renamedOnDisk(cwd, otherwise, held, known);
        if (renames.length > 0) {
          const input = records(renames);
          await run(
            { args: ["update-index", "-z", "--index-info"], input },
            withSettings(lenient, filterSettings(listing)),
          );
        }
        const undo = scratch === null ? null : await undoesWrites(cwd, before, quiet, filters, scratch, run);
        const ends = () => endLeftOf(mark, "a program git started for the turn's commit", say);
        let turns: ReadonlySet<string>;
        try {
          const theirs = [...cleanPrograms(listing)].filter(
            ([name, program]) => !recorded.has(name) && (programs === undefined || programs.get(name) === program),
          );
          const names = new Set(theirs.map(([name]) => name));
          const setUp = new Set(others.filter((name) => !names.has(name)));
          const off = withSettings(lenient, filterSettings(listing));
          const leftAlone = (changed: ReadonlyMap<string, StagedFile>): Promise<IndexEntry[]> =>
            cleanedAlone(cwd, before, lenient, names, filters, changed, run, signals);
          const staged = await besideOthers(
            stageTurn(cwd, before, lenient, { cleaning, setUp, off }, leftAlone, run, signals),
          );
          const last = programListing(cwd, quiet);
          const leftOff = ({ key }: { key: string }): boolean =>
            filterKey(key) !== null && !Object.hasOwn(filters, key);
          turns = staged.own;
          if (!staged.settled && configRecords(last).some(leftOff)) await settleIndex(cwd, lenient, run);
        } catch (error) {
          // Why git failed stays what the error says. What still runs goes with it, for the stop to name.
          const left = await ends();
          throw left !== null && error instanceof Error ? Object.assign(error, { left }) : error;
        }
        const left = await ends();
        // Before the commit, so that HEAD stays where it was.
        if (left !== null) throw new LeftRunningError(left);
        // Nor what a filter wrote: no turn did (CORE-1613).
        await undo?.(turns);
        // Last, and no git from here on starts a program: with no filter at all, since a git that writes the index reads
        // each file again whose time is not before the index's, and with the hooks off that a filter set meanwhile.
        const set = await ask(quiet, HOOK_SETTINGS, { none: true });
        const meanwhile = await ask(quiet, PROGRAMS, { none: true });
        const off = withSettings(withHooksOff(quiet, hookNames(set)), [
          ...filterSettings(meanwhile),
          ...SHORT_LOCK_WAITS,
        ]);
        const listed = async () => ({
          refs: await ask(env, REFS, { at: root }),
          worktrees: await listWorktrees(),
          common,
        });
        const stop = (why: string): never => {
          throw new Error(why, { cause: why });
        };
        const alone = (others: string[]): void => {
          if (others.length > 0) {
            stop(
              `a commit of the run would move more than its branch ${place?.branch}, to which these lead too: ${others.join(", ")}`,
            );
          }
        };
        const head = await ask(off, HEAD_REF, { none: true });
        // The commit the step before left, where HEAD's lacks it and nothing is lost by that (CORE-1660).
        let lacked: string | null = null;
        if (place !== undefined) {
          const now = await listed();
          alone(leadingTo(ref, now, cwd));
          const holder = head === "" || head === ref ? undefined : holderOf(head, now.worktrees, cwd);
          if (holder !== undefined) {
            stop(`HEAD of the run's worktree names ${head}, the branch checked out in ${holder}`);
          }
          // The branch would lose a commit that HEAD left: the one the turn started from, or one the turn made there. A turn
          // that moved the branch off the first itself is the driver's to stop, once it is committed (Ports.descends).
          const keeps = async (commit: string): Promise<boolean> =>
            (await ask(off, ["rev-list", "--max-count=1", commit, `^${parent}`])) === "";
          const isAt = `HEAD is at ${parent.slice(0, 7)}, which does not descend from`;
          if (from !== parent) {
            // By its id: `before` may be `HEAD`.
            const start = before === "HEAD" ? parent : before;
            if (!(await keeps(start))) {
              const why = `${isAt} ${start.slice(0, 7)}, the commit the step before it left`;
              // Every one: where the two share several, a merge can have left out what one of them holds.
              const shared = await ask(off, ["merge-base", "--all", parent, start], { none: true });
              const ids = [start, ...shared.split("\n").filter(Boolean)];
              const [files, ...same] = (await ask(off, ["rev-parse", ...ids.map((id) => `${id}^{tree}`)])).split("\n");
              if (same.length === 0 || same.some((tree) => tree !== files)) stop(why);
              // What HEAD holds beyond it has to be the turn's own: someone else can have committed on that branch since.
              const beyond = async (others: readonly string[]): Promise<string[]> => {
                const input = Buffer.from(`${[parent, ...[start, ...others].map((id) => `^${id}`)].join("\n")}\n`);
                // A ref can lead to a tree, a file or an object that is gone, which hold no commit.
                return (await ask(off, ["rev-list", "--ignore-missing", "--stdin"], { input })).split("\n");
              };
              const own = new Set(await beyond(ledTo));
              const other = (await beyond([])).find((id) => !own.has(id));
              if (other !== undefined)
                stop(`${why}, and holds ${other.slice(0, 7)}, which a ref led to before the turn`);
              lacked = start;
            }
            if (!isNone(from) && from !== start && !(await keeps(from))) {
              stop(`${isAt} ${from.slice(0, 7)}, where the turn left the run's branch`);
            }
          }
        }
        const tree = await ask(off, ["write-tree"]);
        const commits = (files: string, ...parents: string[]): Promise<string> =>
          ask(off, ["commit-tree", files, ...parents.flatMap((id) => ["-p", id]), "-m", message]);
        // The join holds HEAD's own files, and the turn's commit goes on it as it would on HEAD's: with one parent, so that a
        // gate command that asks what HEAD changed, or passes over merges, reads the driver's commit.
        const made = await commits(tree, lacked === null ? parent : await commits(`${parent}^{tree}`, parent, lacked));
        const putsBack = place !== undefined && head !== ref;
        let until = deadline;
        const move = (why: string, how: string[], ...refs: string[]): Promise<string> =>
          ask(off, [...how, "-m", `pharn-loop: ${why}`, ...refs], { until });
        const [updates, names] = [["update-ref", "--no-deref"], ["symbolic-ref"]];
        let isBack = false;
        // From here on the branch may have moved, also when a signal stops the driver: the index is then the commit's.
        signals.cleanups.delete(putBack);
        try {
          await move("the commit of a turn", updates, ref, made, from);
          if (putsBack) {
            await move("back on the run's branch", names, "HEAD", ref);
            isBack = true;
          }
          // What moved with the branch all the same is at a commit that nothing named before: a symbolic ref to a branch that
          // was gone, which git does not list, or a name that another file system than this one takes for the branch's.
          if (place !== undefined) alone(leadingTo(ref, await listed(), cwd, made));
          // As `git commit` ends it: the next turn may start with no round between, and git would refuse it a switch.
          for (const [state, command] of Object.entries(OPEN_STATES)) {
            if (there(join(gitDir, state))) await ask(off, [command, "--quit"]);
          }
        } catch (error) {
          // A turn can leave a lock on HEAD. What is said not to be committed is on no branch.
          until = Math.max(deadline, performance.now() + PUT_BACK_MS);
          try {
            if (isBack) {
              if (head === "") await move("not committed", updates, "HEAD", parent);
              else await move("not committed", names, "HEAD", head);
            }
            if ((await ask(off, commitNamed(ref), { none: true, until })) === made) {
              await move("not committed", updates, ref, from, made);
            }
          } catch (again) {
            const both = (say: (one: NodeJS.ErrnoException) => string): string => {
              const [why, still] = [error, again].map((one) => {
                const { cause } = one as Error;
                return typeof cause === "string" ? cause : say(one as Error);
              });
              return `${why}; and the run's branch ${ref} may still be at the commit ${made}: ${still}`;
            };
            // A stop shows the cause: a system error by its code there, since its message holds a path (CORE-1659).
            const cause = both(({ code, message }) => code ?? message);
            const whole = both(({ message }) => message);
            throw new Error(whole, { cause });
          }
          signals.cleanups.add(putBack);
          throw error;
        }
        if (putsBack) {
          const was = head === "" ? "detached" : `on ${head}`;
          say(
            `pharn-loop: ${escapeControlCharacters(`HEAD was ${was} after the turn: its commit is on the run's branch ${place.branch}, and HEAD is back there`)}\n`,
          );
        }
      } catch (error) {
        if (signals.cleanups.has(putBack)) putBack();
        throw error;
      } finally {
        signals.cleanups.delete(remove);
        remove();
        signals.cleanups.delete(killsLeft);
        closeMark(mark);
      }
    }),
    checkOutAlone: (root, path, { keep, before, setAside, objects, beforeSetup, conversions = NO_CONVERSIONS }) => {
      const { gitDir, commonDir } = runGitDir(root, path);
      const mounted = mountPointIn(path);
      if (mounted !== null) {
        throw new Error(`another file system is mounted in the worktree, at ${JSON.stringify(mounted)}`);
      }
      // The git directories of the run's submodules, which it makes again below (CORE-1375).
      const modules = directoryIn(gitDir, "modules");
      // Read from the directory above: one mounted at `modules` itself counts too.
      const mountedThere = modules === null ? null : mountPointIn(gitDir);
      if (mountedThere !== null) {
        const at = JSON.stringify(mountedThere);
        throw new Error(`another file system is mounted in a submodule's git directory, at ${at}`);
      }
      // With no GIT_DIR or GIT_WORK_TREE of the environment, and both named on the command line: neither a variable nor a
      // `core.worktree` the run wrote can make the reset act on another work tree.
      const inWorktree = worktreeEnv(env);
      // The commit is read from the repository's own git directory, where the squash reads it: `commondir` in the
      // worktree's git directory, which a turn can write, could name one whose objects hold other content under the ids
      // the run's commits name (CORE-1276).
      const common = { GIT_COMMON_DIR: commonDir };
      const from = objects === undefined ? {} : { GIT_OBJECT_DIRECTORY: objects };
      // Which submodules the run moved, and at which commit each is kept, is read from the copy too (CORE-1384).
      const moved = movedSubmodules(path, "HEAD", before, objects);
      const names = ["ls-tree", "-r", "-z", "--name-only", "--full-tree", "HEAD"];
      const committed = setAside
        ? split(outputOf(names, spawnGit(path, names, { env: { ...env, ...common, ...from }, bytes: true })))
        : null;
      // Not `git clean`: it leaves a directory named `.git` inside a tracked one and what the directory of a submodule
      // holds, and lists neither.
      const spared = [...keep, ...moved.map((submodule) => `${submodule.path}/.git`)];
      // A directory a turn made read-only would stop the removal halfway: each is opened first, inside the verified
      // worktree only, and one the run's user cannot open stops it before anything is removed.
      const opened = openDirectories(path, spared);
      // And those of the submodules' git directories: git-annex, for one, keeps its objects in read-only ones.
      const repositories = moved.map(({ path: at }) => directoryIn(path, `${at}/.git`)).filter((dir) => dir !== null);
      const holders: Holders = { modules: modules === null ? [] : [modules], repositories };
      for (const dir of [...holders.modules, ...holders.repositories]) openDirectories(dir, []);
      const aside = emptyWorkTree(path, spared, committed, opened);
      // A new index, and a checkout of every file whatever sparse checkout a turn set: no file the commit holds is left
      // off the disk for a test to write and remove unseen (CORE-1342).
      rmSync(join(gitDir, "index"), { force: true });
      const reset = ["reset", "--hard", "--quiet", "--no-recurse-submodules"];
      // Each moved submodule's index is one of its own: its `.git` can name any repository, a person's included.
      const indexes = mkdtempSync(join(tmpdir(), "pharn-loop-index-"));
      const indexOf = (at: number): string => join(indexes, String(at));
      const givenToLfs: ReadonlySet<string>[] = [];
      try {
        // No filter but those recorded runs at the checkout (CORE-1345): an agent turn can set one, or change what one of
        // the user's runs (CORE-1393), and the gate would run what it writes. Nor is anything fetched (CORE-1344): a promisor remote, its
        // upload-pack and its transport are configuration a turn can write too. Read only now: what was moved aside above
        // can be a file that git's configuration includes there.
        const off = filtersOff(
          path,
          { ...hooksOff(path, inWorktree), ...common, ...from },
          indexes,
          conversions.filters,
          {
            gitArgs: [`--git-dir=${gitDir}`],
            commit: "HEAD",
          },
        );
        checkOut(
          path,
          supervised({ ...off, ...NO_FETCH }, "the checkout of the commit"),
          ...WHOLE_CHECKOUT,
          ...CLONE_LINE_ENDS,
          `--git-dir=${gitDir}`,
          `--work-tree=${path}`,
          ...reset,
        );
        for (const [index, { path: at, commit, repository }] of moved.entries()) {
          const dir = startablePath(join(path, at));
          const off = filtersOff(dir, { ...hooksOff(dir, inWorktree), ...from }, indexes, conversions.filters, {
            gitArgs: [`--git-dir=${repository}`],
            commit,
            submodule: true,
          });
          const own = { ...off, GIT_INDEX_FILE: indexOf(index), GIT_ATTR_NOSYSTEM: "1" };
          const reads = supervised(own, "the checkout of a submodule");
          // Every file of it too, whatever sparse checkout its repository sets: configuration in the commit just written,
          // such as a file an `include.path` there names, can turn one on (CORE-1342). Its line ends are a clone's, as
          // the worktree's are. The index is one file (DRIVER_CONFIG): it goes to the repository below.
          const place = [`--git-dir=${repository}`, `--work-tree=${dir}`];
          // Nor does the attributes file of a person's own configuration convert one: a clone elsewhere has none. Nor does
          // the submodule's own configuration say which attributes hold, by the tree `attr.tree` names, which
          // inLfsAtCheckout does not see, or by letter case (CORE-1602).
          const clone = [
            ...WHOLE_CHECKOUT,
            ...CLONE_LINE_ENDS,
            "-c",
            `core.attributesFile=${devNull}`,
            "-c",
            "attr.tree=",
            "-c",
            `core.ignoreCase=${!tellsLetterCaseApart(dir)}`,
          ];
          givenToLfs.push(
            inLfsAtCheckout(dir, { ...reads, GIT_INDEX_FILE: `${indexOf(index)}.asked` }, [...clone, ...place], commit),
          );
          // And no file of a submodule inside it: `submodule.recurse` in its configuration would have git check those out,
          // from repositories of their own that no copy holds and with the filters these set. git clears for them every
          // variable that says otherwise here.
          checkOut(dir, reads, ...clone, ...place, "read-tree", "--reset", "-u", "--no-recurse-submodules", commit);
        }
        // The checkout converts what the commit holds as git's configuration and attributes say, those an agent turn
        // writes in the git directory the worktree shares included: the gate would run other files than the commit holds
        // (CORE-1345).
        // From the copy too, when there is one: what the checkout wrote is read back against the objects it was written from.
        const reads = {
          ...inWorktree,
          ...common,
          ...NO_FETCH,
          ...from,
        };
        const gitArgs = [`--git-dir=${gitDir}`];
        // Each as its id: the git directory notAsCommitted makes holds no ref.
        const idOf = (name: string): string => {
          const args = ["rev-parse", "--verify", name];
          return outputOf(args, spawnGit(path, [...gitArgs, ...args], { env: reads })).trim();
        };
        const read = objects ?? join(commonDir, "objects");
        const ids = { commit: idOf("HEAD^{commit}"), before: idOf(`${before}^{tree}`) };
        const { converted, folded, edited } = readBack(path, {
          gitDir,
          ...ids,
          reads,
          objects: read,
          conversions,
          beforeSetup,
        });
        // An attribute in a submodule's own git directory converts its files at the checkout above too (CORE-1368).
        for (const [index, { path: at, commit, repository }] of moved.entries()) {
          const dir = startablePath(join(path, at));
          const files = submoduleReadBack(dir, repository, commit, objects, givenToLfs[index]);
          converted.push(...files.converted.map((file) => `${at}/${file}`));
          for (const [file, [own, other]] of files.folded)
            folded.set(`${at}/${file}`, [`${at}/${own}`, `${at}/${other}`]);
        }
        if (converted.length + folded.size + edited.length > 0) {
          const said = [
            ...writtenOtherwiseMessages({ converted, folded }),
            ...(edited.length > 0 ? [editedMessage(edited)] : []),
          ];
          const moved =
            aside === null ? "" : `; what the work tree held beside the commit may be yours, and is in ${aside}`;
          throw new Error(`${said.join("; ")}${moved}`);
        }
        // The setup command runs next: each submodule's git directory is as git clones it, and names no program a turn chose
        // (CORE-1375). Only those of the run are written: under its own git directory, and the `.git` of a moved submodule
        // that is a directory. A link in the place of `modules` goes, and what it names stays.
        if (modules === null) rmSync(join(gitDir, "modules"), { force: true });
        const own = [...moved.entries()].filter(([, { repository }]) => isRenewed(holders, repository));
        // `git init` writes a ref, which runs a hook your configuration names.
        const making = withoutFetch(hooksOff(path, inWorktree));
        renewRepositories(holders, gitDir, (cwd, args) =>
          outputOf(args, spawnGit(cwd, args, { env: making, bytes: true })).toString("latin1"),
        );
        // A moved submodule stays checked out, so git needs the index of what was written there.
        for (const [index, { repository }] of own) copyFileSync(indexOf(index), join(repository, "index"));
      } finally {
        rmSync(indexes, { recursive: true, force: true });
      }
      return aside;
    },
    holdsOnly: (cwd, commit, { filters } = NO_CONVERSIONS) => {
      const [held = ""] = tree(cwd, [], { recorded: filters }).split("+");
      // `d` leaves out the files that are gone.
      const args = [
        "diff-tree",
        "-r",
        "--no-renames",
        "--ignore-submodules=all",
        "--diff-filter=d",
        "--name-only",
        "-z",
      ];
      const other = [...args, commit, held];
      return outputOf(other, spawnGit(cwd, other, { env })) === "";
    },
    squashCommit: (root, { branch, base, tip, ref, candidate, message, worktree }) => {
      const current = commitOf(root, `refs/heads/${branch}`);
      if (current === tip) {
        const others = leadTo(root, branch, worktree);
        if (others.length > 0) {
          const why = `it would move more than the run's branch ${branch}, to which these lead too: ${others.join(", ")}`;
          throw new Error(why, { cause: why });
        }
        const quiet = hooksOff(root, env);
        // A trailer from the system's random source, so that the same change squashed again has another id, on purpose: with
        // the rest of the commit a turn could work the id out beforehand, and plant refs of that name.
        const trailed = `${message}Pharn-Loop-Nonce: ${randomBytes(8).toString("hex")}\n`;
        const made = write(root, quiet, "commit-tree", `${tip}^{tree}`, "-p", base, "-m", trailed);
        writeOwnRef(root, quiet, candidate, made, "pharn-loop: the squash, not delivered yet");
        return made;
      }
      if (current !== null && commitOf(root, ref) === tip) {
        const parents = git(root, "rev-list", "--parents", "-n", "1", current).split(" ").slice(1);
        const sameTree = git(root, "rev-parse", `${current}^{tree}`) === git(root, "rev-parse", `${tip}^{tree}`);
        if (parents.length === 1 && parents[0] === base && sameTree) return current;
      }
      return null;
    },
    squash: (root, { branch, tip, ref, candidate, commit, worktree }) => {
      const head = `refs/heads/${branch}`;
      const quiet = hooksOff(root, env);
      const current = commitOf(root, head);
      // The iterations are kept first: a squash cut short leaves them reachable, and the branch at `tip`. Kept also when the
      // branch holds something else: the run's last commit stays reachable, even once its worktree, and with it a detached
      // HEAD that held the commit, is removed.
      writeOwnRef(root, quiet, ref, tip, KEEPS);
      if (commit === null || (current !== tip && current !== commit)) {
        throw new Error(`the branch ${branch} is at ${current ?? "no commit"}, not at the run's last commit ${tip}`);
      }
      // Moved only from `tip`: a branch that moved meanwhile is left as it is, and the call throws.
      if (current === tip) {
        const move = (why: string, to: string, from: string, by = quiet): string =>
          write(root, by, "update-ref", "--no-deref", "-m", `pharn-loop: ${why}`, head, to, from);
        move("squash the iterations", commit, tip);
        // As after a turn's commit: only `candidate` named the squash before, so any other name there moved with the branch. One
        // that finds a branch git packed by its file alone, such as in another letter case, leads nowhere until this move.
        // A gate command can hold a git there, with a FIFO in the place of a file it reads (CORE-1668).
        const reads = supervised(env, "the look at what moved with the run's branch", { limitMs: squashLookLimitMs });
        try {
          const others = leadToRef(root, head, worktree, commit, reads).filter((name) => name !== candidate);
          if (others.length > 0) {
            throw new Error(
              `it moved more than the run's branch ${branch}, to which these lead too: ${others.join(", ")}`,
            );
          }
        } catch (error) {
          // Also when it cannot look: a resume that finds the branch at the squash does not look again.
          const messageOf = (one: unknown): string => (one instanceof Error ? one.message.trimEnd() : String(one));
          const why = messageOf(error);
          // What held the look can hold this too: a git before 2.50 reads the packed refs to say that a name is ambiguous.
          const settings = [...SHORT_LOCK_WAITS, ["core.warnAmbiguousRefs", "false"] as const];
          const limitMs = Math.min(PUT_BACK_MS, squashLookLimitMs);
          const back = supervised(withSettings(quiet, settings), "what puts the run's branch back", {
            limitMs,
            writes: true,
          });
          try {
            move("not squashed", tip, commit, back);
          } catch (again) {
            const still =
              `${why}; and the run's branch ${branch} may still be at the squash ${commit}: ${messageOf(again)}; ` +
              `\`${putBackCommand({ branch, tip, commit })}\` puts it back: run it before pharn-loop resume or ` +
              "pharn-loop clean, which do not look again";
            throw new Error(still, { cause: still });
          }
          throw new Error(`${why}; the branch is back at the run's last commit`, { cause: why });
        }
      }
      write(root, quiet, "update-ref", "--no-deref", "-d", candidate);
    },
    leftAtSquash: (root, { branch, candidate, tip }, limitMs = HEAD_TIMEOUT_MS) => {
      // By their whole names, as in writeOwnRef: `rev-parse` would look up five more names for each, in the packed refs.
      const args = ["show-ref", "--verify", "--hash", `refs/heads/${branch}`, candidate];
      const result = spawnGit(root, args, { env, timeout: limitMs });
      if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
        throw new ReadTimeLimitError(
          `git did not say in ${limitMs / 1000}s which commit the branch ${branch} is at: the file of that branch or of ` +
            `${candidate}, or packed-refs, may be a pipe`,
        );
      }
      // It exits with 128 when one of them is not there.
      if (result.status !== 0) return null;
      const [at = "", kept] = result.stdout.split("\n");
      return at === kept && at !== tip ? at : null;
    },
    isAncestor: (repo, ancestor, commit) => {
      const args = ["merge-base", "--is-ancestor", ancestor, commit];
      const result = spawnGit(repo, args, { env });
      // 1, with no error: git read both commits, and the first is not in the history of the second.
      if (result.status === 1 && result.error === undefined) return false;
      outputOf(args, result);
      return true;
    },
    keepIterations: (root, ref, tip) => {
      writeOwnRef(root, hooksOff(root, env), ref, tip, KEEPS);
    },
    leadTo,
    deleteBranch,
    removeWorktree: (root, path) => {
      // Only a worktree of this repository named by a run id is removed: a path from a state file that names anything
      // else is refused.
      if (!isRunId(basename(path))) throw new Error(`not a run's worktree: ${path}`);
      const record = (): string[] | undefined => recordOf(root, path);
      const known = record();
      if (known === undefined) {
        // git records the run's worktree somewhere else: moved with `git worktree move`, or behind a path that no
        // longer leads to it. Its record is kept, and so is the run, so that its branch is not deleted from under it.
        const elsewhere = worktreeRecords(root)
          .map(([first = ""]) => (first.startsWith("worktree ") ? first.slice("worktree ".length) : ""))
          .find((recorded) => basename(recorded) === basename(path));
        if (elsewhere !== undefined) {
          throw new Error(
            `git records the worktree of run ${basename(path)} at ${elsewhere}, not at ${path}, and nothing was ` +
              "removed; once git no longer records it, clean removes the run",
          );
        }
        // Nothing to remove: the record is gone, the run's or one git cannot list. Nothing is pruned for it.
        if (there(path)) {
          throw new Error(
            `${path} is not a worktree of this repository; once nothing is at ${path}, clean removes the run`,
          );
        }
        return;
      }
      // Someone locked it so that git keeps it: it is not removed, and nothing of it is.
      if (known.some((line) => line === "locked" || line.startsWith("locked "))) {
        throw new Error(`the worktree ${path} is locked: git worktree unlock ${path} lets clean remove it`);
      }
      // --force: the run has stopped, and what its worktree still holds, checked-out submodules included, is not
      // committed by anyone. Only git removes the directory, and only once it has checked that the directory is still
      // this worktree, its `.git` pointing back at git's record of it. Only the run's record and directory are removed,
      // and nothing is pruned: a prune drops the record and the index of every worktree whose directory is missing, a
      // user's worktree that is moved away or on a disk that is not mounted included. git is given the exact path it
      // recorded, so it finds the record even when the directory, and the directories above it, are gone (git 2.17 and
      // later), and then removes only the record, with its submodules' git directories.
      const [first = ""] = known;
      const recorded = first.slice("worktree ".length);
      const present = there(path);
      const removed = spawnGit(root, ["worktree", "remove", "--force", recorded], {
        env: hooksOff(root, env),
        stdout: "ignore",
      });
      if (removed.status !== 0) {
        // What git said, or why it said nothing: it did not start, or a signal ended it.
        const said = (
          removed.error?.message ||
          removed.stderr?.trim() ||
          `git exited with ${removed.status ?? removed.signal}`
        )
          .split(/\s*\n\s*/)
          .join(" ");
        // The advice is chosen from what is left, not from git's text: whether git still records the worktree, and
        // whether anything is at its path.
        if (record() !== undefined) {
          if (there(path)) {
            throw new Error(
              `git refused to remove the worktree ${path}, and nothing more was removed: ${said}; ` +
                `once nothing is at ${path}, clean removes the run`,
            );
          }
          if (!present) {
            throw new Error(
              `git did not remove its record of the worktree ${path}, whose directory was already gone, and nothing ` +
                `more was removed: ${said}; once git can remove its record, clean removes the run`,
            );
          }
          throw new Error(
            `git removed the worktree ${path} but not its record, and nothing more was removed: ${said}; ` +
              "once git can remove its record, clean removes the run",
          );
        }
        if (!there(path)) {
          throw new Error(
            `git removed its record of the worktree ${path} but not all of its directory in the repository, and ` +
              `nothing more was removed: ${said}; clean removes the run`,
          );
        }
        throw new Error(
          `git removed its record of the worktree ${path} but not all of its files, and nothing more was removed: ` +
            `${said}; removing what is left of ${path} lets clean remove the run`,
        );
      }
      // A worktree git still records is not removed, whatever the steps above returned.
      if (record() !== undefined) throw new Error(`git still records the worktree ${path} after removing it`);
    },
    deleteRefs: (root, prefix, keep) => {
      if (!prefix.endsWith("/")) throw new Error(`not a ref prefix: ${prefix}`);
      // With a ref in the place of the directory, which is no ref of anyone's either.
      const refs = git(root, "for-each-ref", "--format=%(refname)", prefix, prefix.slice(0, -1))
        .split("\n")
        .filter((name) => name !== "" && name !== keep);
      const quiet = hooksOff(root, env);
      for (const name of refs) write(root, quiet, "update-ref", "--no-deref", "-d", name);
      return refs;
    },
    onlyCopies: (root, request) => onlyCopiesOf(env, root, request),
  };
}

// What `clean` asks before it removes a run's worktree (CORE-1263). A submodule checked out in a run's worktree has its
// git directory under the worktree's own git directory, so a commit the agent makes there exists only there until it is
// pushed, and removing the worktree deletes it.

/** A submodule commit a run's commits record whose only copy is in a repository that removing its worktree deletes. */
export interface OnlyCopy {
  /** The submodule's path from the repository root; a nested one is under its parent's path. */
  path: string;
  commit: string;
  /** The git directory that holds the copy. */
  repository: string;
  /** The submodule's checkout in the worktree when its git directory is `repository`, or null (the worktree is gone). */
  checkout: string | null;
  /** The remotes of `repository`, as `git remote` lists them: none when it has none. */
  remotes: string[];
}

/** The most levels `onlyCopies` reads below a `modules` directory, and the most levels of nested submodules. */
const MODULES_DEPTH = 32;

/** The refs a repository keeps a commit by: every ref under `refs/`, not a detached HEAD, which the next checkout drops. */
const LOCAL_REFS = "--glob=refs/*";

/**
 * Where `path` leads: as placeOf finds it, but a symbolic link at `path` itself is followed too when its target is
 * there. What removing a worktree deletes is found this way: git removes a symbolic link in the worktree, never what it
 * names, so an object directory a link in the worktree names survives, and one that an alternates entry names through a
 * link elsewhere does not.
 */
function realPlaceOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return placeOf(path);
  }
}

/** True when `path` is `dir` or inside it. */
function isWithin(dir: string, path: string): boolean {
  const inside = relative(realPlaceOf(dir), realPlaceOf(path));
  return !(inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside));
}

/** What a git command said when it failed, on one line. */
function saidBy(result: SpawnSyncReturns<string>): string {
  return (result.error?.message || result.stderr?.trim() || `git exited with ${result.status ?? result.signal}`)
    .split(/\s*\n\s*/)
    .join(" ");
}

/** True when `error` says that a path does not exist. */
function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** True when `error` says that a path does not exist, or that one of its directories is a file. */
function isAbsent(error: unknown): boolean {
  return isMissing(error) || (error instanceof Error && "code" in error && error.code === "ENOTDIR");
}

/**
 * The text of the file at `path`, or null when there is none. Throws when it is there and cannot be read, with the code
 * of the system's error, by which a stop names it.
 */
function readIfThere(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (isAbsent(error)) return null;
    const { code, message } = error as NodeJS.ErrnoException;
    throw Object.assign(new Error(`cannot read ${path}: ${message}`), { code });
  }
}

/**
 * The worktree's own git directories under `<common>/worktrees/`: those whose `gitdir` file, read relative to the
 * directory, names `<worktree>/.git`, or a `.git` in a directory with the worktree's name. Found from git's record, not
 * from the worktree, so a worktree whose directory is gone is found too. Throws when a record is there and cannot be
 * read: it may be the worktree's.
 */
function ownGitDirs(common: string, worktree: string): string[] {
  // Compared as removeWorktree finds the run's record: a symbolic link above the worktree is followed, even when its
  // target is gone, and one at the worktree's own path is not.
  const target = placeOf(worktree);
  const name = basename(resolve(worktree));
  return recordDirs(common).filter((own) => {
    const recorded = readIfThere(join(own, "gitdir"))?.trim() ?? "";
    if (recorded === "") return false;
    const at = dirname(resolve(own, recorded));
    // A run's worktree is named by its run id, which no other worktree has. The name alone still matches when a
    // directory above the worktree moved, or a symbolic link above it now names another directory, so the two paths
    // no longer compare.
    return placeOf(at) === target || basename(at) === name;
  });
}

/** The gits that say where the refs lead: each ref with its id and, for a name of another ref, the last of the chain. */
const REFS = ["for-each-ref", "--format=%(objectname) %(refname) %(symref)"];
/** `-z` keeps a path with a newline in it on one line. */
const WORKTREES = ["worktree", "list", "--porcelain", "-z"];
const COMMON_DIR = ["rev-parse", "--git-common-dir"];
const GIT_DIR = ["rev-parse", "--absolute-git-dir"];
/** Exits with 1 when HEAD is detached. */
const HEAD_REF = ["symbolic-ref", "--quiet", "HEAD"];
/** Exits with 1 when `name` names no commit. */
const commitNamed = (name: string): string[] => ["rev-parse", "--verify", "--quiet", `${name}^{commit}`];
/** The files of a git directory that say a merge, a cherry-pick or a revert is under way, each with the git that ends it. */
const OPEN_STATES = { MERGE_HEAD: "merge", CHERRY_PICK_HEAD: "cherry-pick", REVERT_HEAD: "revert" };
/** The reflog's word for the ref that keeps a run's iterations. */
const KEEPS = "pharn-loop: keep the iterations";

/** The id git gives for no commit: the old value of a ref that is not there. */
const isNone = (id: string): boolean => /^0+$/.test(id);

/** The records of a listing of WORKTREES, each as its lines. */
function recordsOf(listing: string): string[][] {
  const records: string[][] = [[]];
  for (const line of listing.split("\0")) {
    if (line === "") records.push([]);
    else records.at(-1)?.push(line);
  }
  return records.filter((lines) => lines.length > 0);
}

/** The path a record of WORKTREES names. */
const pathOfRecord = ([first = ""]: readonly string[]): string => first.slice("worktree ".length);

/**
 * The record of the worktree at `path`. Compared without the symbolic links above the path: git may record the path it was
 * given or the one it resolved, and the directories may be gone.
 */
function recordFor(path: string, records: string[][]): string[] | undefined {
  const target = placeOf(path);
  return records.find((record) => record[0]?.startsWith("worktree ") && placeOf(pathOfRecord(record)) === target);
}

/** The worktree of `records`, but for the one at `path`, that has the branch `ref` checked out. */
function holderOf(ref: string, records: string[][], path: string): string | undefined {
  const own = recordFor(path, records);
  const holder = records.find((record) => record !== own && record.includes(`branch ${ref}`));
  return holder && pathOfRecord(holder);
}

/**
 * What else leads to `ref`, in words, but for HEAD of the worktree at `path`: another name for it, a link to its file, and
 * HEAD of another worktree. With `at`, each ref and each HEAD at that commit too. From what git `listed` of the repository
 * whose git directory is `common`. For a message: control characters are escaped, since a turn or a gate command can have
 * made the path or the name.
 */
function leadingTo(
  ref: string,
  listed: { refs: string; worktrees: string[][]; common: string },
  path?: string,
  at?: string,
): string[] {
  // Where the file system does not tell letter case apart, a name in other letters finds the same ref (CORE-1643).
  const isRef = (name: string): boolean => foldedPath(name) === foldedPath(ref);
  const refs = listed.refs.split("\n").flatMap((line) => {
    // As far as each goes: git gives the last ref of a chain of names.
    const [id, name = "", leads = ""] = line.split(" ");
    return isRef(leads) || (id === at && !isRef(name)) ? [name] : [];
  });
  const own = path === undefined ? undefined : recordFor(path, listed.worktrees);
  const heads = listed.worktrees.flatMap((record) => {
    const leads = record.some(
      (line) => (line.startsWith("branch ") && isRef(line.slice("branch ".length))) || line === `HEAD ${at}`,
    );
    return leads && record !== own ? [`HEAD of the worktree ${pathOfRecord(record)}`] : [];
  });
  return [...refs, ...linksTo(listed.common, ref), ...heads].map(escapeControlCharacters);
}

/**
 * Where the absolute `path` leads as the system follows it: each symbolic link on the way, one at `path` itself too, before
 * a `..` that comes after it, also when nothing is there in the end. Past MAX_LINKS links, where that stops.
 */
function leadsFrom(path: string): string {
  let at: string = sep;
  let links = 0;
  const rest = path.split(sep).reverse();
  for (let name = rest.pop(); name !== undefined; name = rest.pop()) {
    // `join` takes an empty name and a `.` for nothing, and a `..` for the directory above, which `at` holds no link in.
    const next = join(at, name);
    const target = name === ".." || links >= MAX_LINKS ? null : linkAt(next);
    if (target === null) {
      at = next;
      continue;
    }
    links += 1;
    if (isAbsolute(target)) at = sep;
    rest.push(...target.split(sep).reverse());
  }
  return at;
}

/**
 * The symbolic links of the file system under `refs/` of the git directory `common` that lead to the file of `ref`, to a
 * directory above it, or from it to another: git reads what such a link leads to as a ref of its own, and names no other.
 * The file need not be there: a branch that git packed has none until it moves. Nor need a link name it in its letter case.
 */
function linksTo(common: string, ref: string): string[] {
  const file = foldedPath(leadsFrom(join(common, ref)));
  const followed = new Set<string>();
  const below = (dir: string): string[] => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      // git removes a directory whose refs it packed meanwhile.
      if (isMissing(error)) return [];
      throw error;
    }
    return entries.flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return below(path);
      if (!entry.isSymbolicLink()) return [];
      const leads = foldedPath(leadsFrom(path));
      if (file === leads || file.startsWith(`${leads}${sep}`)) return [`the link ${relative(common, path)}`];
      // git reads the refs of a directory that a link leads to as well: one of them can be such a link. Each once.
      const directory = directoryId(path);
      if (directory === null || followed.has(directory)) return [];
      followed.add(directory);
      return below(path);
    });
  };
  try {
    return below(join(common, "refs"));
  } catch (error) {
    // The system names the path as it is, which a turn or a gate command can have made: as leadingTo gives a name. With the
    // system's code, by which a stop names it (CORE-1659).
    const { code, message } = error as NodeJS.ErrnoException;
    throw Object.assign(new Error(escapeControlCharacters(message), { cause: error }), { code });
  }
}

/** Which directory `path` leads to, whatever name finds it, or null when it leads to a file, to nothing or to itself. */
function directoryId(path: string): string | null {
  try {
    const found = statSync(path, { bigint: true });
    return found.isDirectory() ? `${found.dev}:${found.ino}` : null;
  } catch (error) {
    if (isAbsent(error) || (error as NodeJS.ErrnoException).code === "ELOOP") return null;
    throw error;
  }
}

/** The directories of git's records of the worktrees whose repository has the git directory `common`. */
function recordDirs(common: string): string[] {
  const dir = join(common, "worktrees");
  try {
    return readdirSync(dir).map((entry) => join(dir, entry));
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

/**
 * Every repository under `<gitDir>/modules/`, and under each one's own `modules/`: a directory that holds `HEAD` and
 * `objects`. Symbolic links are not followed. Throws when a directory is deeper than it reads, or when a name is not
 * UTF-8, which Node reads as another name: a copy there would go unseen.
 */
function moduleRepositories(gitDir: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > MODULES_DEPTH) {
      if (existsSync(dir)) throw new Error(`cannot read ${dir}: it is more than ${MODULES_DEPTH} levels deep`);
      return;
    }
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      // U+FFFD: Node read a byte of the name that is not UTF-8, so the name names another directory, if any.
      if (entry.name.includes("\ufffd"))
        throw new Error(`cannot read ${dir}: the name of a directory in it is not UTF-8`);
      const path = join(dir, entry.name);
      if (existsSync(join(path, "HEAD")) && existsSync(join(path, "objects"))) {
        found.push(path);
        walk(join(path, "modules"), depth + 1);
      } else {
        walk(path, depth + 1);
      }
    }
  };
  walk(join(gitDir, "modules"), 0);
  return found;
}

/** Runs git in one repository and returns what it did. */
type GitIn = (args: readonly string[]) => SpawnSyncReturns<string>;

function onlyCopiesOf(
  env: NodeJS.ProcessEnv,
  root: string,
  { worktree, base, tips }: { worktree: string; base: string; tips: readonly string[] },
): OnlyCopy[] {
  // The root's common git directory is found as `commonDir` finds it, with the environment `createGit` was given.
  const commonDir = spawnGit(root, ["rev-parse", "--git-common-dir"], { env });
  if (commonDir.status !== 0) throw new GitFailedError(`cannot read ${root}: ${saidBy(commonDir)}`);
  const common = pathFrom(root, commonDir.stdout.trim());
  // Every other read runs with this environment, and reads a repository by its git directory alone: a submodule's
  // core.worktree may name a directory that is gone.
  const read: NodeJS.ProcessEnv = {
    // No variable points git at another repository or other objects: GIT_OBJECT_DIRECTORY or
    // GIT_ALTERNATE_OBJECT_DIRECTORIES would hide a commit a copy holds, or show one it does not.
    ...worktreeEnv(env),
    // A fetch would show a commit the copy did not hold.
    ...NO_FETCH,
  };
  const inRepository =
    (repository: string): GitIn =>
    (args) =>
      // Read whole: a comparison of two commits lists every path that differs, up to GIT_BUFFER.
      spawnGit(repository, [`--git-dir=${repository}`, `--work-tree=${repository}`, ...args], { env: read });
  const inRoot = inRepository(common);
  /** The commit `name` names in the repository `run` reads, or null when it names none. */
  const commitIn = (run: GitIn, name: string): string | null => {
    const result = run(["rev-parse", "--verify", "--quiet", `${name}^{commit}`]);
    return result.status === 0 ? result.stdout.trim() : null;
  };
  const held = new Map<string, boolean>();
  /** True when `repository` has `commit`; throws when git cannot read it. Each repository and commit is read once. */
  const holds = (repository: string, commit: string): boolean => {
    const key = `${repository}\0${commit}`;
    const known = held.get(key);
    if (known !== undefined) return known;
    const result = inRepository(repository)(["rev-parse", "--verify", "--quiet", `${commit}^{commit}`]);
    if (result.status !== 0 && result.status !== 1)
      throw new GitFailedError(`cannot read ${repository}: ${saidBy(result)}`);
    held.set(key, result.status === 0);
    return result.status === 0;
  };
  /** True when a ref that `which` selects in `repository`, its remote-tracking refs or all its refs, reaches `commit`. */
  const reaches = (repository: string, commit: string, which: "--remotes" | typeof LOCAL_REFS): boolean => {
    const result = inRepository(repository)(["rev-list", "-n", "1", commit, "--not", which]);
    if (result.status !== 0) throw new GitFailedError(`cannot read ${repository}: ${saidBy(result)}`);
    return result.stdout.trim() === "";
  };
  /** The remotes of `repository`, as `git remote` lists them. */
  const remotesOf = (repository: string): string[] => {
    const result = inRepository(repository)(["remote"]);
    if (result.status !== 0) throw new GitFailedError(`cannot read ${repository}: ${saidBy(result)}`);
    return result.stdout.split("\n").filter((name) => name !== "");
  };
  /** The gitlinks that `to` holds and `from` (null: the empty tree) does not, in the repository `run` reads. */
  const changedGitlinks = (
    run: GitIn,
    where: string,
    from: string | null,
    to: string,
  ): { path: string; commit: string }[] => {
    // The empty tree's id depends on the repository's object format, so git computes it.
    const empty = from === null ? run(["hash-object", "-t", "tree", devNull]) : null;
    if (empty !== null && empty.status !== 0) throw new GitFailedError(`cannot read ${where}: ${saidBy(empty)}`);
    const start = from ?? empty?.stdout.trim() ?? "";
    // Plumbing, so no external diff runs; a submodule its configuration ignores is listed all the same.
    const diff = run(["diff-tree", "-r", "-z", "--no-renames", "--ignore-submodules=none", start, to]);
    if (diff.status !== 0) throw new GitFailedError(`cannot compare ${start} with ${to} in ${where}: ${saidBy(diff)}`);
    // Each entry is ":<old mode> <new mode> <old object> <new object> <status>" and its path; a submodule's new mode is
    // 160000.
    const fields = diff.stdout.split("\0");
    const links: { path: string; commit: string }[] = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const [, mode, , object] = (fields[i] ?? "").slice(1).split(" ");
      const path = fields[i + 1] ?? "";
      if (mode !== "160000" || object === undefined) continue;
      // U+FFFD: git gave a path that is not UTF-8, decoded as another path, which can be neither found on disk nor
      // named to git. Whether its copy is the only one cannot be told.
      if (path.includes("\ufffd"))
        throw new Error(`cannot read ${where}: the path of a submodule ${to} records is not UTF-8`);
      links.push({ path, commit: object });
    }
    return links;
  };
  /** The git directory of the repository checked out at `checkout`, or null when none is. */
  const checkedOutAt = (checkout: string): string | null => {
    if (!existsSync(join(checkout, ".git"))) return null;
    const result = spawnGit(checkout, ["rev-parse", "--absolute-git-dir"], { env: read });
    if (result.status !== 0) throw new GitFailedError(`cannot read ${checkout}: ${saidBy(result)}`);
    return result.stdout.trim();
  };

  const owns = ownGitDirs(common, worktree);
  let modules: string[] | undefined;
  /** The repositories under the worktree's own git directories, read once, and only when a copy is not checked out. */
  const repositories = (): string[] => {
    modules ??= owns.flatMap(moduleRepositories);
    return modules;
  };
  const doomed = (path: string): boolean => owns.some((own) => isWithin(own, path)) || isWithin(worktree, path);
  const same = (a: string, b: string): boolean => realPlaceOf(a) === realPlaceOf(b);
  /**
   * True when removing the worktree leaves every object directory `repository` reads: its own, and its alternates,
   * followed from one to the next, a relative one read from the directory that names it. Throws when an alternates file
   * is there and cannot be read, or holds an entry git reads C-quoted: one that starts with `"`. Such an entry may name
   * the run's copy in a way this check does not decode, so the check fails rather than take it for another directory.
   */
  const survives = (repository: string): boolean => {
    const seen = new Set<string>();
    const pending = [join(repository, "objects")];
    for (let objects = pending.pop(); objects !== undefined; objects = pending.pop()) {
      if (seen.has(objects)) continue;
      seen.add(objects);
      if (doomed(objects)) return false;
      const alternates = readIfThere(join(objects, "info", "alternates")) ?? "";
      for (const line of alternates.split("\n")) {
        if (line === "" || line.startsWith("#")) continue;
        if (line.startsWith('"')) {
          throw new Error(
            `cannot read the alternates of ${repository}: ${join(objects, "info", "alternates")} holds a quoted entry`,
          );
        }
        pending.push(resolve(objects, line));
      }
    }
    return true;
  };
  /** The checkout's own repository of the submodule whose copy is `repository`, under the common git directory. */
  const checkoutsOwn = (repository: string): string | null => {
    const own = owns.find((dir) => isWithin(dir, repository));
    return own === undefined ? null : join(common, relative(realPlaceOf(own), realPlaceOf(repository)));
  };
  /** True when a ref of a repository that removing the worktree leaves, with every object it reads, keeps `commit`. */
  const keptBy = (repository: string, commit: string): boolean =>
    holds(repository, commit) && survives(repository) && reaches(repository, commit, LOCAL_REFS);
  /** True when a repository that removing the worktree leaves keeps `commit` reachable. */
  const keptElsewhere = (holders: readonly string[], others: readonly string[], commit: string): boolean =>
    holders.some((holder) => reaches(holder, commit, "--remotes")) ||
    others.some((other) => keptBy(other, commit)) ||
    holders.some((holder) => {
      const own = checkoutsOwn(holder);
      return own !== null && existsSync(join(own, "HEAD")) && keptBy(own, commit);
    });

  const found: OnlyCopy[] = [];
  const seen = new Set<string>();
  const visit = (
    run: GitIn,
    where: string,
    commits: readonly string[],
    from: string | null,
    prefix: string,
    depth: number,
  ): void => {
    // Deeper than it reads, a copy would go unseen.
    if (depth > MODULES_DEPTH) {
      throw new Error(`cannot read ${where}: its submodules are nested more than ${MODULES_DEPTH} levels deep`);
    }
    for (const tip of commits) {
      for (const link of changedGitlinks(run, where, from, tip)) {
        const path = `${prefix}${link.path}`;
        const key = `${path}\0${link.commit}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const checkout = join(worktree, path);
        const checkedOut = checkedOutAt(checkout);
        const isDoomed = checkedOut !== null && doomed(checkedOut);
        // The checked-out copy first: only when it does not hold the commit are the worktree's other copies read.
        const holders =
          checkedOut !== null && isDoomed && holds(checkedOut, link.commit)
            ? [checkedOut]
            : repositories().filter((candidate) => holds(candidate, link.commit));
        const holder = holders[0];
        // The repository its nested submodules are read from: the copy, or a checkout that removing the worktree leaves.
        const parent = holder ?? (checkedOut !== null && holds(checkedOut, link.commit) ? checkedOut : undefined);
        // No repository of the run's holds the commit: nothing to keep, and no nested submodule to read.
        if (parent === undefined) continue;
        const others = checkedOut !== null && !isDoomed ? [checkedOut] : [];
        if (holder !== undefined && !keptElsewhere(holders, others, link.commit)) {
          found.push({
            path,
            commit: link.commit,
            repository: holder,
            checkout: checkedOut !== null && same(holder, checkedOut) ? checkout : null,
            remotes: remotesOf(holder),
          });
        }
        // The submodules nested in it, compared with the commit `from` recorded at its path, when its copy has it.
        const entry = from === null ? null : run(["rev-parse", "--verify", "--quiet", `${from}:${link.path}`]);
        const recorded = entry?.status === 0 ? entry.stdout.trim() : null;
        const before = recorded !== null && holds(parent, recorded) ? recorded : null;
        visit(inRepository(parent), parent, [link.commit], before, `${path}/`, depth + 1);
      }
    }
  };
  const tipCommits = [
    ...new Set(tips.map((tip) => commitIn(inRoot, tip)).filter((tip): tip is string => tip !== null)),
  ];
  visit(inRoot, root, tipCommits, commitIn(inRoot, base), "", 0);
  return found;
}

// The oldest git the driver runs. `run`, `resume`, `answer` and `clean` read `git --version` before they ask
// git anything else, and refuse an older git: a run started on one could fail partway, or never be cleaned.

/**
 * The oldest git the driver runs, set by `git worktree list --porcelain -z` (2.36), which is read by `run` to place the
 * run's worktree, and by `clean` and a run that cannot start to find the worktree.
 * The next newest the driver uses: `git add --sparse` (2.34), `git rev-parse --path-format` (2.31), `git diff
 * --no-relative` (2.28), `git init --object-format` (2.27), `git add --pathspec-from-file` (2.25) and `git config
 * --type` (2.18). The versions come from git's Documentation/RelNotes, and 2.27, which they do not give, from
 * Documentation/git-init.txt.
 */
export const GIT_MIN_VERSION = "2.36.0";

/**
 * The version in what `git --version` printed, as `major.minor.patch`: the first line that starts `git version X.Y`, a
 * missing patch read as 0 and what follows dropped (`(Apple Git-154)`, `.windows.1`, `.rc2`, `.GIT`). Null when no line
 * does.
 */
export function gitVersionOf(printed: string): string | null {
  for (const line of printed.split("\n")) {
    const match = line.match(/^git version (\d+)\.(\d+)(?:\.(\d+))?/);
    if (match !== null) return `${Number(match[1])}.${Number(match[2])}.${Number(match[3] ?? 0)}`;
  }
  return null;
}

/**
 * How long the read of the commit HEAD names may take: it reads the configuration and a ref, which a turn can make a pipe. So
 * long may the read take too that says whether a run's branch was left at its squash (Git.leftAtSquash).
 */
const HEAD_TIMEOUT_MS = 30_000;

/** How long `git --version` may take before it is killed. */
export const GIT_VERSION_TIMEOUT_MS = 30_000;

/**
 * Why the driver refuses the git whose `git --version` gave `read`, as `spawnSync` returns it, or null when it does
 * not. What git printed is shown escaped, and at most 100 characters of it. `limit` is the milliseconds it had. `advice`
 * follows a version that is too old; null leaves it out, for a caller that says what to do itself.
 */
export function gitVersionRefusal(
  read: {
    error?: Error;
    status: number | null;
    signal?: string | null;
    stdout: string;
    stderr?: string;
  },
  limit: number = GIT_VERSION_TIMEOUT_MS,
  advice: string | null = "install a newer git",
): string | null {
  const unreadable = `cannot read git's version: "git --version"`;
  if (read.error !== undefined) {
    if ((read.error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
      return `${unreadable} was killed at its limit of ${limit / 1000}s`;
    }
    return `cannot run "git --version": ${read.error.message}`;
  }
  if (read.status !== 0) {
    const said = firstLine(read.stderr ?? "");
    return `${unreadable} exited ${read.status ?? read.signal}${said === "" ? "" : `: ${shown(said.slice(0, 100))}`}`;
  }
  const version = gitVersionOf(read.stdout);
  if (version === null) return `${unreadable} printed ${shown(firstLine(read.stdout).slice(0, 100))}`;
  if (isNewer(GIT_MIN_VERSION, version)) {
    const then = advice === null ? "" : `: ${advice}`;
    return `git ${version} is older than ${GIT_MIN_VERSION}, the oldest git this pharn-loop runs${then}`;
  }
  return null;
}

/** The first line of `text`, without a carriage return at its end. */
function firstLine(text: string): string {
  return text.split("\n")[0]?.replace(/\r$/, "") ?? "";
}

/** Why no git can judge a run in `env`, or null when one can: no directory of its PATH that is searched holds a git. */
function gitMissing(env: NodeJS.ProcessEnv): string | null {
  if (env.PATH === undefined) return null;
  const { git, passedOver } = lookupOf(env.PATH);
  if (git !== null) return null;
  if (passedOver !== null) {
    return (
      "cannot find git outside this repository and any checkout above this directory: put the directory of a git an " +
      "agent turn cannot write on the PATH"
    );
  }
  return "cannot find git: no directory of the PATH holds it, and a relative or an empty entry is not searched";
}

/**
 * Why the driver refuses the git on the PATH of `env`, or null when it does not. It is killed after `limit` ms. Every
 * later call of this process runs the git read here (gitProgram), unless the git a run's state names is put in its
 * place (useRecordedGit), whose version is then read the same way.
 */
export function gitVersionProblem(env: NodeJS.ProcessEnv, limit: number = GIT_VERSION_TIMEOUT_MS): string | null {
  const missing = gitMissing(env);
  if (missing !== null) return missing;
  return gitVersionRefusal(spawnGit(undefined, ["--version"], { env: judgeEnv(env), timeout: limit }), limit);
}

/**
 * Why the driver refuses `git`, the git a run's state names, by its version, as `gitVersionProblem` reads it in `env`
 * with that git in place, with or without a PATH; null when it does not. A null `git`, which a run started with no PATH
 * names, is the one `env` itself leads to. A version that is too old comes with no advice:
 * the caller says what to do. The lookup is as it was afterwards.
 */
export function recordedGitVersionProblem(
  git: string | null,
  env: NodeJS.ProcessEnv,
  limit: number = GIT_VERSION_TIMEOUT_MS,
): string | null {
  const restore = useRecordedGit(env, git);
  try {
    return gitVersionRefusal(spawnGit(undefined, ["--version"], { env: judgeEnv(env), timeout: limit }), limit, null);
  } finally {
    restore();
  }
}
