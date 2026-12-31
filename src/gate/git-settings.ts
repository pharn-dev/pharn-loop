import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import type { GitSetting } from "../driver/state.js";
import { type InTime, pathBytes, placeOnWay, type ReadGit, readAsJudge, withSettings } from "../git.js";
import { followed, placesOf } from "../repository.js";
import { shown } from "../text.js";
import { listsReplaceRefs } from "./git-read.js";

// What the git that the setup and gate commands start reads of the repository and no commit holds: its hooks and its
// configuration, with the files they name (CORE-1577), and the files of the commit that `info/exclude` names, which a
// search or a linter then passes over (CORE-1621). They are part of what judges a run, as a test runner's settings are,
// and an agent turn or a test can write them. So the run records them once, just before its first agent turn, when the
// entry's setup and gate commands have run, and holds them against that record after each agent turn, each later setup
// command and each gate command: a difference stops it `gate-command-changed`, by name, before any command runs with it.
// Nothing is turned off, and nothing in the repository is written. The gits that read here are the judge's (readAsJudge).
//
// The repository's replace refs count beside them (CORE-1611): with one, git reads another object for the one that a commit
// holds, or that a ref a gate command compares with names, and no ref moves. The driver's own gits read none. The
// commit-graph file can do the same and is not in the record, since `git gc` writes it by itself: the git of a setup or gate
// command reads none instead (withoutCommitGraph, CORE-1943).
//
// Every setting counts but those of HARMLESS: a list of the settings that name a program is never whole, and one that
// names none can also change what a gate command's git says, as `core.whitespace` does for `git diff --check`.

/**
 * The settings whose change stops no run. Each says why its value names no program, no file that runs and no place code is
 * taken from, and why no gate command's git says anything else for it. What is unsure is not here: the run then stops, and
 * a person decides. git gives the first and the last part of a key in lower case.
 */
const HARMLESS: readonly { key: RegExp; value?: RegExp }[] = [
  // Text that git writes into a commit it makes, which a turn may give any commit of its own.
  { key: /^user\.(?:name|email)$/ },
  // Text for a person, which `git format-patch` puts into a cover letter.
  { key: /^branch\..+\.description$/s },
  // The name of a branch or a number that an editor or a hosting tool keeps for itself, as `vscode-merge-base` and
  // `gh-merge-base`: git reads none of them. No setting of git's own has a hyphen (test/unit/git-settings.test.ts).
  { key: /^branch\..+\.[a-z0-9]+(?:-[a-z0-9]+)+$/s },
  // git-lfs writes these two by itself: the one version of its settings there is, and which sign-in a server asks for, by
  // its name. A `=` in the URL is not taken: see FORGED_LINE.
  { key: /^lfs\.repositoryformatversion$/, value: /^0$/ },
  { key: /^lfs\.[^=]+\.access$/s, value: /^(?:none|private|basic|negotiate|ntlm)$/ },
];

/**
 * A line of a value that a git-lfs before 3.8.1 takes for a setting of its own: it reads git's listing line by line, each
 * cut at its first `=`.
 */
const FORGED_LINE = /\n[^\S\n]*[a-z0-9-]+\.[^\n=]*=/i;

/** True when a change of the setting `key`, of value `value`, stops no run. */
export const isHarmless = (key: string, value: string): boolean =>
  !FORGED_LINE.test(value) &&
  HARMLESS.some((harmless) => harmless.key.test(key) && (harmless.value?.test(value) ?? true));

/** The name of the git directory that all the others are read from: when it is another, nothing else says more. */
const GIT_DIRECTORY = "git directory of the worktree";

const INCLUDE = /^include(?:if\..*)?\.path$/s;
/** The settings and the variables that name a directory git takes hooks or programs from. */
const DIRECTORIES = /^(?:core\.hookspath|init\.templatedir|GIT_TEMPLATE_DIR|GIT_EXEC_PATH)$/;
/**
 * The variables that can name a program, and GIT_CONFIG, the file that `git config` alone reads: not one that names a
 * configuration every git reads, which is read as one, or a trace git writes.
 */
const VARIABLES = /^(?:GIT_(?!CONFIG_|TRACE)\w+|SSH_ASKPASS|EDITOR|VISUAL|PAGER)$/;
/** The settings that name no file but a trace git writes, another after each command, or none at all, and can be many. */
const NAME_NO_FILE = /^(?:trace2\.|branch\.|remote\..*\.fetch$)/s;

/** git's paths and values are bytes: a string holds one character for each here. */
const bytes = (path: string): Buffer => Buffer.from(path, "latin1");
const latin = (path: string): string => Buffer.from(path, "utf8").toString("latin1");
const text = (path: string): string => bytes(path).toString("utf8");

/** `path` from `base`, with every `..` left in: the system follows a link before one, which `resolve` does not. */
const from = (base: string, path: string): string => (isAbsolute(path) ? path : `${base}/${path}`);

/** True when `path` is `dir` or below it, by their names. */
const isBelow = (dir: string, path: string): boolean => !/^\.\.(?:\/|$)/.test(relative(dir, path));

/**
 * Where `path` leads, its symbolic links resolved: of one that is not there, where the deepest directory above it that is
 * does, and the target of a link that leads nowhere.
 */
function placeOf(path: string): string {
  try {
    return realpathSync.native(bytes(path), { encoding: "buffer" }).toString("latin1");
  } catch {
    const above = dirname(path);
    if (above === path) return path;
    try {
      const target = readlinkSync(bytes(path), { encoding: "buffer" }).toString("latin1");
      return `${placeOf(above)}/${basename(path)} -> ${target}`;
    } catch {
      return `${placeOf(above)}/${basename(path)}`;
    }
  }
}

interface Content {
  kind: "absent" | "file" | "directory" | "other" | "unreadable";
  /** All that counts of it, and what a stop shows of it. */
  what: string;
  shows: string;
}

/** What is at `path`: for a file, its bytes and who may execute it. One that cannot be read counts by the reason. */
function contentOf(path: string): Content {
  try {
    const stats = statSync(bytes(path));
    if (stats.isDirectory()) return { kind: "directory", what: "directory", shows: "a directory" };
    if (!stats.isFile()) return { kind: "other", what: "other", shows: "neither a file nor a directory" };
    const held = readFileSync(bytes(path));
    const hash = createHash("sha256").update(held).digest("hex");
    const runs = stats.mode & 0o111;
    const shows = `a file of ${held.length} byte${held.length === 1 ? "" : "s"}, sha256 ${hash.slice(0, 12)}, mode ${(stats.mode & 0o777).toString(8)}`;
    return { kind: "file", what: `${runs} ${hash}`, shows };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unreadable";
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ENAMETOOLONG")
      return { kind: "absent", what: "absent", shows: "not there" };
    return { kind: "unreadable", what: code, shows: `not readable (${code})` };
  }
}

/**
 * The keys and the values that may hold a secret, as the token of an HTTP header or the password of a proxy: neither a stop
 * nor the record says the value.
 */
const SECRET_KEY = /^credential\.|extraheader|cookie|proxy$|(?<!ask)pass|token|secret|key|auth|smtpuser/i;
const SECRET_VALUE =
  /authorization|bearer|passw|sshpass|token|secret|key\s*[:=]|\bgh[a-z]_|(?<!\S)\S[^\s:]*:\S+@|\s(?:-u|--user)\b/i;
/**
 * `text` without the user, the password and the query of each URL in it, which can hold a key. In one pass over it: a turn
 * can write a value of any length.
 */
export const withoutCredentials = (text: string): string =>
  text
    .replace(/\S+/g, (word) => {
      const user = word.indexOf("//") + "//".length;
      const end = word.lastIndexOf("@");
      return word.includes("//") && end >= user ? word.slice(0, user) + word.slice(end + 1) : word;
    })
    // Up to the end of the word, a quote inside the query too, but for one that closes the word.
    .replace(/(:\/\/(?:(?!:\/\/)[^\s?])*)\?\S*?(?=['"]?(?:\s|$))/g, "$1?…");
const SHOWN_AT_MOST = 200;

/** What a stop shows of the value of the setting `key`, as text. */
function valueShown(key: string, value: string): string {
  const cut = withoutCredentials(text(value));
  if (SECRET_KEY.test(key) || SECRET_VALUE.test(cut)) return "(value not shown)";
  return shown(cut.length > SHOWN_AT_MOST ? `${cut.slice(0, SHOWN_AT_MOST)}…` : cut);
}

/** True when a stop shows the value of the setting or the variable `key` as it is, and so may show what the value names too. */
const isShownWhole = (key: string, value: string): boolean => valueShown(key, value) === shown(text(value));
/** An option after a blank: a path that holds one is a command, or may be. */
const OPTION = /[\t\n\r ]-/;
/** What follows the start of a path in a name: the rest can be the arguments of a command, with a secret in them. */
const REST = " (the rest not shown)";
/**
 * What ends the key of a file that is named by the start of its path: a hash of the path, which tells it from others that
 * start the same. No text for people holds it, since a short secret can be guessed from it, as from `hash`.
 */
const PATH_ID = / #[0-9a-f]{64}$/;
const pathId = (path: string): string => ` #${createHash("sha256").update(path).digest("hex")}`;
/** What a stop says of a path that is not there and that no setting on record names: often a whole command. */
const NAMED_OUTSIDE = ", named in git's configuration outside the repository (value not shown)";

/** The name that people are shown of what a record holds under `key`: the one it had there, `was`. */
const nameOf = (key: string, was?: GitSetting): string => was?.whole ?? key.replace(PATH_ID, "");

/** A line for people of each of `settings`, what gitSettings gave. */
export const settingsShown = (settings: Readonly<Record<string, GitSetting>>): string[] =>
  Object.entries(settings).map(([key, setting]) => `${nameOf(key, setting)}: ${setting.shows}`);

interface Setting {
  /** The file it is in, null when it is in none. */
  file: string | null;
  key: string;
  value: string;
}

/** What git lists of its configuration in the work tree `root` with `args`. */
async function settingsOf(git: ReadGit, root: string, ...args: string[]): Promise<Setting[]> {
  const listed = await git(["config", "--null", "--show-origin", ...args, "--list"]);
  const fields = listed.toString("latin1").split("\0");
  const found: Setting[] = [];
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const [origin = "", record = ""] = fields.slice(at, at + 2);
    const line = record.indexOf("\n");
    const [key, value] = line === -1 ? [record, "true"] : [record.slice(0, line), record.slice(line + 1)];
    found.push({ file: origin.startsWith("file:") ? from(root, origin.slice(5)) : null, key, value });
  }
  return found;
}

const fromHome = (path: string, home: string): string => (path.startsWith("~/") ? `${home}${path.slice(1)}` : path);

const SHELL_WORD = /(?:\\.|'[^']*'|"(?:\\.|[^"\\])*"|[^\s'"\\;&|()<>])+/gs;
/** The same with the bracket right before it: a word that an unquoted command is part of goes on after it. */
const AFTER_BRACKET = new RegExp(`\\)?${SHELL_WORD.source}`, SHELL_WORD.flags);

/** The words of `command` as a shell takes them, each quote and backslash that it reads out. */
const shellWords = (command: string, word = SHELL_WORD): string[] =>
  (command.match(word) ?? []).map((written) =>
    written.replace(/'([^']*)'|\\(.)|"/gs, (_, literal?: string, next?: string) => literal ?? next ?? ""),
  );

/**
 * The words of the command `value` that may name a file: as a shell takes them, and split at each quote and operator too,
 * for a command inside another; and `value` whole, for a program that no shell starts. A name alone at its start is one a
 * shell looks for on the PATH.
 */
function wordsOf(value: string, home: string): string[] {
  const command = value.replace(/^\s*!/, "").replace(/\$(?:HOME\b|\{HOME\})/g, () => home);
  const lists = [[command.trim()], shellWords(command), command.split(/[\s'"`;&|(){}<>=]+/)];
  const words = lists.flatMap((list) => list.filter((word, index) => word !== "" && (index > 0 || word.includes("/"))));
  return [...new Set(words.map((word) => fromHome(word, home)))];
}

/**
 * What follows a command or a variable in the words of `value`, as `/x.sh` in `"$(git rev-parse --git-common-dir)/x.sh"`:
 * as it is written, and with every quote and backslash out, as the shell reads `"$(...)"/'x.sh'` and `$(...)/x\.sh`. Then
 * the rest of each word of the shell, and of a shell that it starts, for a name with a space or a bracket in it.
 */
function endsOf(value: string): string[] {
  const plain = [value, value.replace(/\\(.)|['"]/gs, "$1")].flatMap((written) =>
    [...written.matchAll(/(?:\)|`|\$\w+|\})["']?(\/[^\s'"`;&|(){}<>=$]+)/g)].map(([, end = ""]) => end),
  );
  const words = shellWords(value, AFTER_BRACKET);
  const inside = words.flatMap((word) => shellWords(word, AFTER_BRACKET));
  // Not a word that starts with the `/`: `grep -v '/HEAD'` names no file, and .git/HEAD changes as a person switches branches.
  const rests = [...words, ...inside].flatMap((word) =>
    [...word.matchAll(/(?:\)|`|\$\w+|\})(?=\/.)/gs)].map(({ index, 0: before }) => word.slice(index + before.length)),
  );
  return [...new Set([...plain, ...rests.filter((rest) => rest.length <= LONGEST_PATH)])];
}

/** The longest path a system here opens, in bytes: Linux's. */
const LONGEST_PATH = 4096;

/**
 * The lines of the exclude file `held` that are not empty and no comment. git leaves out a byte order mark at its start, and
 * ripgrep from 15.0.0 on each one there, before it reads the first line.
 */
const linesOf = (held: string): string[] =>
  held
    .replace(/^(?:\xef\xbb\xbf)+/, "")
    .split(/\r?\n/)
    .filter((line) => line !== "" && !line.startsWith("#"));

const hashOf = (lines: readonly string[]): string => createHash("sha256").update(JSON.stringify(lines)).digest("hex");
/** What tells `lines` of an exclude file from others, for people. */
const idOf = (lines: readonly string[]): string => `sha256 ${hashOf(lines).slice(0, 12)}`;

/** `lines` of an exclude file for people: the first, how many more there are, and what tells them from others. */
function linesShown(lines: readonly string[]): string {
  const [first = ""] = lines;
  const start = shown(text(first.slice(0, SHOWN_AT_MOST)));
  if (lines.length === 1 && first.length <= SHOWN_AT_MOST) return start;
  return `${start}${lines.length > 1 ? ` and ${lines.length - 1} more` : ""} (${idOf(lines)})`;
}

/** A class in a pattern that stands for no `/`: letters, digits and marks, or a range of letters or of digits. */
const PLAIN_CLASS = /\[(?:[a-z]-[a-z]|[A-Z]-[A-Z]|[0-9]-[0-9]|[^\][!^\-/\\])+\]/g;
/** The same with a `!` or a `^` first. ripgrep and Biome let it stand for a `/` too, and git does not. */
const OTHER_THAN = /(\[[!^](?:[a-z]-[a-z]|[A-Z]-[A-Z]|[0-9]-[0-9]|[^\][!^\-/\\])+\])/;
/** The most patterns that one line is spelled out in, and the longest line that is, in characters. */
const SPELLED_AT_MOST = 100;
const LINE_AT_MOST = 4096;

/**
 * A line with `!` that git, ripgrep and Biome read alike: names, `*`, `**` and one slash between two of them. `src/***` is
 * every file below for git, and those of the one directory for the others. ripgrep 14 finds no name that ends with a
 * dot, and no `a/b/c` where it is told to search `a` (`deeper`).
 */
const PLAIN_BACK = /^!(?!.*\*{3})\/?(?:[\w.*-]+\/)?[\w.*-]*[\w*-]\/?$/;

/**
 * What `pattern` names, and what ripgrep 14 makes of one with a slash in it, where it is told to search a directory: it
 * takes `src/deep/a.js` for `src/a.js` when it searches `src`, so git is asked for each `a.js` below `src`.
 */
const deeper = (pattern: string): string => pattern.replace(/^(.+\/)(?!\*\*\/?$)([^/]+\/?)$/s, "$1**/$2");

/** `line` without the blanks at its end. By hand: a pattern would try again from each blank of a long run. */
function withoutBlanks(line: string): string {
  const chars = text(line);
  let end = chars.length;
  while (end > 0 && /\p{White_Space}/u.test(chars.charAt(end - 1))) end -= 1;
  return latin(chars.slice(0, end));
}

/**
 * The patterns that `line` of an exclude file stands for, for a git that is to list each file that some tool passes over for
 * it: the line itself, for git, and what ripgrep and Biome make of it. They leave out every blank at its end, take `{a,b}`
 * for either and `\/` for a `/`, and let `[!a]` stand for a `/` too. Null for a line that has no such patterns, as one with
 * a brace alone, or a class that git reads otherwise, and for one that is not UTF-8: ripgrep up to 15 reads none after it.
 */
export function spelledOut(line: string): string[] | null {
  const short = withoutBlanks(line);
  if (short.length > LINE_AT_MOST || latin(text(line)) !== line) return null;
  // More braces than that spell more patterns than are taken.
  if (/[{}]/.test(short) && (/[\\[]/.test(short) || short.split("{").length > 10)) return null;
  const brace = /\{([^{}]*)\}/;
  let spelled = [short.replace(/\\\//g, "/").replace(/\/+/g, "/")];
  while (spelled.some((pattern) => brace.test(pattern))) {
    spelled = spelled.flatMap((pattern) => {
      const at = brace.exec(pattern);
      if (at === null) return [pattern];
      const after = pattern.slice(at.index + at[0].length);
      return (at[1] ?? "").split(",").map((one) => pattern.slice(0, at.index) + one + after);
    });
    if (spelled.length > SPELLED_AT_MOST) return null;
  }
  // Split by a class with a group, each second part is one.
  const parts = spelled.map((pattern) => pattern.split(OTHER_THAN));
  if (parts.some((held) => held.some((part, at) => at % 2 === 0 && /[{}[]/.test(part.replace(PLAIN_CLASS, "")))))
    return null;
  if (parts.some((held) => spelled.length * 2 ** ((held.length - 1) / 2) > SPELLED_AT_MOST)) return null;
  spelled = parts.flatMap((held) =>
    held.reduce<string[]>(
      (before, part, at) => before.flatMap((start) => (at % 2 === 0 ? [start + part] : [start + part, `${start}/`])),
      [""],
    ),
  );
  // What a brace held at the start of a line is no sign of git's.
  const named = spelled.map((pattern) => pattern.replace(/^[!#]/, "\\$&"));
  return [...new Set([line, ...named])].filter((pattern) => pattern !== "");
}

/** How a reading takes what it cannot read, and whose hooks and settings it takes. */
export interface ReadingOptions {
  /**
   * True for the record: a hook or a file that cannot be read has it fail, since nothing would show that it changed. A
   * reading to compare names it.
   */
  record?: boolean;
  /**
   * The repository's, or those of the git directories of the submodules checked out in the run's worktree, which a round
   * makes again and a gate command can write.
   */
  of?: "repository" | "submodules";
  /** The files of the work tree that a round's start leaves, though git ignores them, as pathText gives them. */
  keep?: readonly string[];
  /** The record that this reading is held against: each worktree it names counts still, whatever became of git's record. */
  before?: Readonly<Record<string, GitSetting>>;
  /**
   * True for what every worktree of the repository shares, and nothing that is one worktree's own: what one run read is
   * held against what the next one finds (src/left-settings.ts). `cwd` is then the git common directory.
   */
  shared?: boolean;
  /**
   * True for a list for a person, held against nothing (CORE-1670): what starts nothing as it is is left out, a hook's
   * sample, another worktree and a file that is not there. With `shared`.
   */
  list?: boolean;
}

/** The work tree of a shared reading: nothing can be there, so a relative path in a setting leads nowhere. */
const NO_WORKTREE = "/dev/null/worktree";

/** The files that `info/exclude` names which a reading names one by one: a pattern can name every file of the commit. */
const EXCLUDED_NAMED_AT_MOST = 100;

/** What the name of a linked worktree starts with in the record. That one comes or goes stops no run by itself. */
const WORKTREE = "git worktree ";

/** The linked worktrees that `settings`, what gitSettings gave, names: a person's or another run's, not the one it was read in. */
export const worktreesIn = (settings: Readonly<Record<string, GitSetting>>): string[] =>
  Object.keys(settings)
    .filter((name) => name.startsWith(WORKTREE))
    .map((name): string => JSON.parse(name.slice(WORKTREE.length)));

/** How long a reading may take: a file that git opens and nobody writes, as a pipe, would hold it forever. */
const READING_LIMIT_MS = 2 * 60_000;

/**
 * What a git started in the work tree at `cwd` with `env` reads of the repository and no commit holds, each by a name for
 * people: each hook, each setting but the harmless ones, each file where a turn can write that a setting or a variable
 * names, each replace ref, and each file of the commit that `info/exclude` names. That is in the repository's git directory
 * and in each of its work trees. Rejects when git cannot say. A path that can be a whole command has only its start in its
 * name, and a hash of it in its key.
 *
 * What a shared reading gave is kept from one pharn-loop to the next: a change of a name, or of what a hash is of, needs a
 * new KEPT_VERSION (src/left-settings.ts), and any reading a new STATE_VERSION (src/driver/state.ts): a `resume` holds what
 * the run's state recorded against what is there.
 */
export async function gitSettings(
  cwd: string,
  env: NodeJS.ProcessEnv,
  options: ReadingOptions = {},
): Promise<Record<string, GitSetting>> {
  if (options.of === "submodules") {
    // Most worktrees check out none: no git is started for those.
    const own = followed(join(cwd, ".git"));
    if (own !== null && !existsSync(join(own, "modules"))) return {};
  }
  const about = { what: "the reading of the repository's git settings", limitMs: READING_LIMIT_MS };
  return await readAsJudge(cwd, env, about, (git, inTime) => readSettings(git, inTime, cwd, env, options));
}

type Passes = GitSetting["passes"];
type Goes = GitSetting["goes"];

async function readSettings(
  git: ReadGit,
  inTime: InTime,
  cwd: string,
  env: NodeJS.ProcessEnv,
  { record = false, of = "repository", keep = [], before = {}, shared: isShared = false, list = false }: ReadingOptions,
): Promise<Record<string, GitSetting>> {
  const asked = ["--git-common-dir", "--absolute-git-dir"];
  const answers = (await git(["rev-parse", "--path-format=absolute", ...asked])).toString("latin1").split("\n");
  const [common = "", own = ""] = answers;
  if (answers.length !== 3) throw new Error("the path of the git directory has a line break");
  // git gives the origin of a setting relative to where it runs.
  const here = latin(cwd);
  const root = isShared ? NO_WORKTREE : here;
  const home = latin(env.HOME ?? "");
  const main = dirname(common);
  // Each worktree of the repository: `run` can be started from a linked one, which is a person's as the main one is. A turn
  // can move git's record of one away, or the worktree itself, and what a setting names there would no longer be looked at.
  const registered = placesOf({ root: cwd, commonDir: text(common) });
  const worktrees = worktreesIn(before);
  const places = {
    ...registered,
    worktrees: [...registered.worktrees, ...worktrees.map((path) => ({ path, bare: false }))],
  };
  const reached = new Map<string, boolean>();
  const inReach = (path: string): boolean => {
    const reach =
      reached.get(path) ??
      (placeOnWay(text(path), places) !== null || worktrees.some((dir) => isBelow(latin(dir), path)));
    reached.set(path, reach);
    return reach;
  };
  // Within one reading a directory leads to one place.
  const known = new Map<string, string>();
  const leadsTo = (path: string): string => {
    const place = known.get(path) ?? placeOf(path);
    known.set(path, place);
    return place;
  };
  /** The deepest of `path` and the directories above it that is there, a link that leads nowhere too. */
  const deepest = (path: string): string => {
    // With `//`, or a slash at its end, one of them would end in a slash, and the system follows a link there.
    for (let at = path.replace(/\/+(?=\/|$)/g, ""); ; at = dirname(at)) {
      inTime();
      try {
        lstatSync(bytes(at));
        return at;
      } catch {
        if (dirname(at) === at) return at;
      }
    }
  };
  /** The link that leads nowhere for which nothing is at `path`, itself or one on the way, or null when there is none. */
  const deadLinkOn = (path: string): string | null => {
    const at = deepest(path);
    return contentOf(at).kind === "absent" ? at : null;
  };
  /**
   * Where `path`, of a setting or a variable, leads from. A shared reading has no work tree for a relative one. A list takes
   * it from the main one where it goes through the git directory: by such a path no run records what a work tree holds.
   */
  const placed = (path: string): string => {
    const inMain = from(main, path);
    const gitAlone = { checkout: text(common), gitDir: text(common), worktrees: [] };
    return list && placeOnWay(text(inMain), gitAlone) !== null ? inMain : from(root, path);
  };
  /** True for a path in this work tree that no link leads out of: a file there is the commit's, or goes at a round's start. */
  const inTree = (path: string): boolean => isBelow(root, path) && isBelow(leadsTo(root), placeOf(path));
  const ignored = new Map<string, Promise<ReadonlySet<string>>>();
  /** The files that git ignores and does not track in `top`, a directory or a file of this work tree. */
  const ignoredIn = (top: string): Promise<ReadonlySet<string>> => {
    const listing =
      ignored.get(top) ??
      git([
        ...["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--"],
        `:(top,literal)${text(relative(root, top))}`,
      ]).then(
        (listed) =>
          new Set(
            listed
              .toString("latin1")
              .split("\0")
              .filter(Boolean)
              .map((path) => from(root, path)),
          ),
      );
    ignored.set(top, listing);
    return listing;
  };
  const kept = new Set(keep.map((path) => from(root, pathBytes(path).toString("latin1"))));
  /** Whether a round's start removes `path`, in or at `top`: git ignores it, or a link above it, or it is not there. */
  const goesFrom = async (top: string, path: string, there: boolean): Promise<boolean> => {
    if (!inTree(top) || kept.has(path)) return false;
    if (!there) return true;
    const listing = await ignoredIn(top);
    for (let at = path; isBelow(top, at); at = dirname(at)) if (listing.has(at)) return true;
    return false;
  };

  /** Whose hooks and settings are read: nobody's for the repository's own, the submodule's by its git directory's name. */
  let owner = "";
  const found = new Map<
    string,
    { what: unknown[]; shows: string[]; passes: Passes; goes: Goes; whole?: string | undefined }
  >();
  const labelOf = (kind: string, name: string): string => `git ${kind}${owner} ${shown(text(name))}`;
  /** `more` ends the key of a path that is not in it whole, and `whole` is then its name where that may be shown. */
  const add = (
    kind: string,
    name: string,
    { what, shows, passes = null, goes = null }: { what: unknown; shows: string; passes?: Passes; goes?: Goes },
    more = "",
    whole?: string,
  ): void => {
    const label = `${labelOf(kind, name)}${more}`;
    const already = found.get(label) ?? { what: [], shows: [], passes, goes, whole };
    already.what.push(what);
    already.shows.push(shows);
    // One that is there twice may change, and goes, only as both do.
    if (already.passes !== passes) already.passes = null;
    if (already.goes !== goes) already.goes = null;
    found.set(label, already);
  };
  /**
   * The start of `path` that holds no argument, where the path can be a whole command (CORE-1942): up to the first
   * character, after the name of the work tree it is in, that a plain path seldom has.
   */
  const startOf = (path: string): string => {
    const dir = [main, root].find((top) => path.startsWith(`${top}/`)) ?? "";
    return dir + (/^[\w./+-]*/.exec(path.slice(dir.length))?.[0] ?? "");
  };
  /** `path` for people where it can hold a secret: its start, and that there is more. */
  const startShown = (path: string): string => {
    const start = startOf(path);
    return `${shown(text(start))}${start === path ? "" : REST}`;
  };
  /**
   * Keeps from the record what cannot be read, for `why`: nothing would show that it changed. It names what is there of
   * `path`, and of one that is not to be shown whole, as `isWhole` says, the start.
   */
  const unread = (kind: string, path: string, why: string, isWhole = true): void => {
    if (!record) return;
    const at = deepest(path);
    throw new Error(
      `git ${kind} ${isWhole ? shown(text(at)) : startShown(at)} is ${why}, so no change of it would show`,
    );
  };
  /** `path` as people read it: from the main work tree, or from this one. */
  const named = (path: string): string =>
    [main, root].filter((dir) => isBelow(dir, path)).map((dir) => relative(dir, path) || ".")[0] ?? path;
  /**
   * Adds where `path` leads, which is the same whether something is there or not, unless a symbolic link is on the way. One
   * that a setting names may come and go with it: the setting counts itself.
   */
  const addPlace = (kind: string, path: string, passes: Passes, goes: Goes = null): void => {
    const place = placeOf(path);
    add(kind, named(path), { what: place, shows: `at ${shown(text(place))}`, passes, goes });
  };

  /** The files of the index that git takes the `patterns` of an exclude file to name, with letter case told apart or not. */
  const namedBy = async (patterns: readonly string[], ignoreCase: boolean): Promise<ReadonlySet<string>> => {
    if (patterns.length === 0) return new Set();
    // The git directory of a shared reading is no work tree, and git wants one there. It reads the index alone.
    const at = isShared ? ["--work-tree=."] : [];
    const listing = ["ls-files", "-z", "--cached", "--ignored", "--exclude-from=/dev/stdin"];
    const input = bytes(patterns.map((pattern) => `${pattern}\n`).join(""));
    const names = await git([...at, "-c", `core.ignoreCase=${ignoreCase}`, ...listing], input);
    // git lists a file in a merge conflict once for each side.
    return new Set(names.toString("latin1").split("\0").filter(Boolean));
  };
  /**
   * Adds the files of the commit that `info/exclude` of the git directory `dir` names. git goes on tracking them and says
   * nothing, and ripgrep, Biome and other tools of a gate pass over them. A line that names no such file adds
   * nothing: tools write their own there, Claude Code among them. In a shared reading the files are those of the main work
   * tree's index.
   */
  const addExcluded = async (dir: string): Promise<void> => {
    const path = `${dir}/info/exclude`;
    const { kind, what, shows } = contentOf(path);
    // The same whether the file is there or not, unless a link is on the way, as to a file that a build writes.
    addPlace("file", path, null);
    if (kind === "unreadable") unread("file", path, shows);
    if (kind !== "file" && kind !== "absent") add("file", named(path), { what, shows });
    const lines = linesOf(kind === "file" ? readFileSync(bytes(path)).toString("latin1") : "");
    const place = shown(text(named(path)));
    const isBack = (line: string): boolean => line.startsWith("!");
    const back = lines.filter(isBack);
    /** What git is asked for each line. One with `!` is not to take back more than the tools do, and `//` would. */
    const asked = lines.map((line) => {
      inTime();
      if (!isBack(line)) return spelledOut(line)?.map(deeper) ?? null;
      return line.includes("//") ? null : (spelledOut(line.slice(1))?.map((pattern) => `!${pattern}`) ?? null);
    });
    // A line that git cannot be asked about counts itself, with those that may take back what it names.
    const unasked = lines.filter((line, at) => !isBack(line) && asked[at] === null);
    const but = back.length > 0 ? `, but for what is taken back by ${linesShown(back)}` : "";
    if (unasked.length > 0) {
      const says = `${linesShown(unasked)}${but}, which tools that search or check the project can read otherwise than git`;
      // In their order: the last line that names a file decides.
      const what = lines.filter((line, at) => isBack(line) || asked[at] === null);
      add("exclusion lines of", named(path), { what, shows: says, passes: "removed" });
    }
    const all = asked.flatMap((patterns) => patterns ?? []);
    const naming = all.filter((pattern) => !isBack(pattern));
    const byAny = await namedBy(naming, true);
    if (byAny.size === 0) return;
    const inCase = back.length === 0 ? byAny : await namedBy(all, false);
    // Where every tool reads the lines with `!` as git does, a file that they take back is hidden from none.
    const isTaken = back.length > 0 && back.every((line) => PLAIN_BACK.test(line));
    const left = isTaken ? [await namedBy(all, true), inCase] : [byAny];
    const hidden = [...byAny].filter((file) => left.some((names) => names.has(file)));
    if (hidden.length === 0) return;
    // One that only some tools pass over may be hidden from the others later: for its letter case, for how they read the
    // line, or since a line with `!` takes it back. So a file counts with who finds it named. It counts with the lines with
    // `!` too, since a tool can follow one where git does not, and with every line where git cannot be asked about one.
    const asWritten = lines.filter((line, at) => !isBack(line) && asked[at] !== null);
    const written = await namedBy(asWritten, false);
    const isAsWritten = naming.join("\n") === asWritten.join("\n");
    const spelled = isAsWritten ? written : await namedBy(naming, false);
    const readings = [written, spelled, back.length === 0 ? spelled : inCase];
    const isUnsure = lines.some((line, at) => isBack(line) && asked[at] === null);
    // A hash, since it is a part of what each file counts with.
    const taking = hashOf(isUnsure ? lines : back);
    const id = ` (its lines: ${idOf(lines)})`;
    const saysOf = (withId: boolean): string =>
      `named in ${place}${withId ? id : ""}${but}, and tools that search or check the project can pass over it`;
    const namesOf = (file: string): boolean[] => readings.map((names) => names.has(file));
    for (const file of hidden.slice(0, EXCLUDED_NAMED_AT_MOST)) {
      const byAll = namesOf(file).every(Boolean);
      // Who else finds it named does not show, so the lines tell what was from what is.
      const says = `${saysOf(isUnsure || !byAll)}${byAll ? "" : ", though not all of them"}`;
      // With its path, one character a byte: two that are not UTF-8 can have one name as text.
      add("exclusion of", file, { what: [file, namesOf(file), taking], shows: says, passes: "removed" });
    }
    const more = hidden.slice(EXCLUDED_NAMED_AT_MOST);
    if (more.length === 0) return;
    const counts = more.map((file) => [file, namesOf(file)]);
    add("exclusion of", "more files", { what: [counts, taking], shows: `${more.length} more, ${saysOf(true)}` });
  };

  /** The files that a setting or a variable names, or git reads. `isWhole`: the whole path may be shown. */
  const files = new Map<string, { comes: Passes; isWhole: boolean }>();
  const listed = new Set<string>();
  /** Adds what is at `path`, a hook in the hooks directory `top`. */
  const addHook = async (top: string, path: string): Promise<void> => {
    inTime();
    const { kind, what, shows } = contentOf(path);
    if (kind === "unreadable") unread("hook", path, shows);
    if (list && path.endsWith(".sample")) return;
    const place = placeOf(path);
    const through = place === path ? "" : ` at ${shown(text(place))}`;
    const goes = await goesFrom(top, path, true);
    // git runs no `.sample`, and copies its own there. One on record counts: a hook of a person's can source it.
    const passes = path.endsWith(".sample") ? "added or removed" : goes ? "removed" : null;
    add("hook", named(path), { what: [place, what], shows: `${shows}${through}`, passes, goes: goes ? "hook" : null });
  };
  /** Adds the files of the hooks directory `path`, at any depth and through links. `top` is the one git is told. */
  const addDirectory = async (path: string, passes: Passes, top = path): Promise<void> => {
    const { kind, what, shows } = contentOf(path);
    if (kind === "unreadable") unread("directory", path, shows);
    if (path === top || !inTree(top)) addPlace("directory", path, passes);
    // Of a directory below one in the work tree, git tracks the files alone. A link in its place is a file.
    else if (leadsTo(path) !== `${leadsTo(dirname(path))}/${basename(path)}`) await addHook(top, path);
    // A person can turn hooks off with a file or /dev/null in the directory's place.
    if (kind !== "directory" && kind !== "absent") add("directory", named(path), { what, shows });
    if (kind !== "directory" || listed.has(leadsTo(path))) return;
    listed.add(leadsTo(path));
    let names: string[] = [];
    try {
      names = readdirSync(bytes(path), { encoding: "buffer" }).map((name) => name.toString("latin1"));
    } catch (error) {
      // git starts a hook by its name, whoever may list the directory.
      const code = (error as NodeJS.ErrnoException).code ?? "unreadable";
      unread("directory", path, `not listed (${code})`);
      add("directory", named(path), { what: code, shows: `not listed (${code})` });
    }
    for (const name of names) {
      const at = `${path}/${name}`;
      if (contentOf(at).kind === "directory") await addDirectory(at, null, top);
      else await addHook(top, at);
    }
  };

  const directories = new Map<string, Passes>();
  /** Keeps what `value`, of the setting or variable `name`, names where a turn can write. `comes` is as take says. */
  const follow = (name: string, value: string, comes: Passes): void => {
    if (NAME_NO_FILE.test(name)) return;
    if (DIRECTORIES.test(name)) {
      const path = placed(fromHome(value, home));
      if (value !== "" && inReach(path) && directories.get(path) !== null) directories.set(path, comes);
      return;
    }
    const ends = endsOf(value)
      .flatMap((end) => [common, own, main].map((dir) => `${dir}${end}`))
      .filter((path) => contentOf(path).kind !== "absent");
    const isShown = isShownWhole(name, value);
    // One that is not there counts as that: a turn could make it.
    for (const path of [...wordsOf(value, home).map(placed), ...ends]) {
      if (inTree(path) || !inReach(path)) continue;
      // A directory starts nothing. For a setting on record it says that no file was there.
      if (comes === null && contentOf(path).kind === "directory") continue;
      const already = files.get(path);
      // Where no file is known to have that name it can be a command with its arguments, and one of them a secret (CORE-1942).
      const isWhole =
        already?.isWhole === true ||
        startOf(path) === path ||
        (isShown && !OPTION.test(path) && !["absent", "unreadable"].includes(contentOf(path).kind));
      files.set(path, { comes: already?.comes === null ? null : comes, isWhole });
    }
  };
  /**
   * Follows an include, or any other setting. What a setting on record names may come and go with it, and so may what a
   * variable names, which no turn sets; what one of a person's own configuration names may not, since nothing says that a
   * turn did not set it there: `comes`.
   */
  const take = async ({ file, key, value }: Setting, comes: Passes): Promise<void> => {
    // No git runs for most of them, and a long path in one takes seconds.
    inTime();
    if (!INCLUDE.test(key)) {
      follow(key, value, comes);
      return;
    }
    const at = from(file === null ? root : dirname(file), fromHome(value, home));
    if (inReach(at)) await readFile(at, comes);
    else await followOutside(at);
  };
  /** What a file includes depends on the directory it is reached through, and two names of one lead to the same. */
  const identityOf = (path: string): string => `${leadsTo(dirname(path))}/${basename(path)}`;
  const read = new Set<string>();
  /**
   * Follows what the file at `path`, outside the repository, includes and names in it, whatever its condition says: a
   * command can make another repository, where it holds. The file itself is a person's, and is not on record.
   */
  const followOutside = async (path: string): Promise<void> => {
    const id = identityOf(path);
    if (read.has(id) || contentOf(path).kind !== "file") return;
    read.add(id);
    // One that git cannot parse names nothing that runs.
    const settings = await settingsOf(git, here, "--file", text(path)).catch(() => []);
    for (const setting of settings) await take({ ...setting, file: path }, null);
  };
  /** Adds the settings of the file at `path`, and of those it includes, whatever their condition says. */
  const readFile = async (path: string, comes: Passes): Promise<void> => {
    const id = identityOf(path);
    if (read.has(id)) return;
    read.add(id);
    const { kind, what, shows } = contentOf(path);
    if (kind === "unreadable") unread("file", path, shows);
    if (list && kind === "absent" && deadLinkOn(path) === null) return;
    const goes = (await goesFrom(path, path, kind !== "absent")) ? "file" : null;
    addPlace("file", path, comes, goes);
    // One that a setting names and that is not there now can be once a command runs.
    if (kind === "absent" && comes !== null) add("file", named(path), { what, shows, passes: comes, goes });
    if (kind === "absent") return;
    let settings: Setting[] = [];
    try {
      if (kind === "file") settings = await settingsOf(git, here, "--file", text(path));
      else add("file", named(path), { what, shows, goes });
    } catch {
      // git cannot parse it: it counts as a whole.
      add("file", named(path), { what, shows, goes });
    }
    for (const { key, value } of settings) {
      if (isHarmless(key, value)) continue;
      const says = `${valueShown(key, value)} in ${shown(text(named(path)))}`;
      const label = latin(withoutCredentials(text(key)));
      add("setting", label, { what: [key, leadsTo(path), value], shows: says, goes });
      await take({ file: path, key, value }, "added or removed");
    }
  };
  /** Adds the hooks and the settings of the git directory `dir`. */
  const readGitDirectory = async (dir: string): Promise<void> => {
    await readFile(`${dir}/config`, null);
    await readFile(`${dir}/config.worktree`, null);
    await addDirectory(`${dir}/hooks`, null);
    // Attributes say what git converts and compares, and a graft which commit comes before another.
    for (const name of ["attributes", "grafts"]) files.set(`${dir}/info/${name}`, { comes: null, isWhole: true });
  };
  /**
   * `files` for a list: without what is not there. Where a link that leads nowhere is on the way, that link counts by its own
   * path: a merge can bring what it leads to.
   */
  const presentFiles = (): typeof files => {
    const present: typeof files = new Map();
    for (const [path, how] of files) {
      // Behind a directory that nobody may search it is unreadable, not gone, and addFiles says so.
      const at = contentOf(path).kind === "absent" ? deadLinkOn(path) : path;
      if (at !== null) present.set(at, how);
    }
    return present;
  };
  /**
   * Where `path`, of which only the start is shown, leads, for people: the start of that too, and what a link on the way that
   * leads nowhere holds, which is on the disk and no argument. What follows the link in `path` can be one, and is left out.
   */
  const cutPlace = (path: string): string => {
    const link = deadLinkOn(path);
    if (link === null) return startShown(placeOf(path));
    const at = `${placeOf(dirname(link))}/${basename(link)}`;
    return `${startShown(at)} -> ${shown(text(placeOf(link).slice(at.length + " -> ".length)))}`;
  };
  /**
   * Adds each of `files`, which are named, with what is there. Each counts by itself, also where only the start of its path is
   * shown and another starts the same: what one variable names goes with it alone, and another argument is another path.
   */
  const addFiles = (): void => {
    for (const [path, { comes, isWhole }] of list ? presentFiles() : files) {
      inTime();
      const { kind, what, shows } = contentOf(path);
      if (kind === "unreadable") unread("file", path, shows, isWhole);
      const place = placeOf(path);
      const start = startOf(path);
      const isPlain = start === path;
      const through = place === path ? "" : ` at ${isPlain ? shown(text(place)) : cutPlace(path)}`;
      const by = !isWhole && kind === "absent" && comes === null ? NAMED_OUTSIDE : "";
      const entry = { what: [place, what], shows: `${shows}${through}${by}`, passes: comes };
      if (isPlain) add("file", named(path), entry);
      else
        add("file", named(start), entry, `${REST}${pathId(path)}`, isWhole ? labelOf("file", named(path)) : undefined);
    }
    files.clear();
  };

  if (of === "submodules") {
    for (const { dir, linked } of repositoriesBelow(`${own}/modules`, inTime)) {
      owner = ` of the submodule ${shown(text(relative(`${own}/modules`, dir)))}`;
      if (linked) addPlace("directory", dir, null);
      if (!isRepository(dir)) continue;
      await readGitDirectory(dir);
      for (const [path, comes] of directories) await addDirectory(path, comes);
      directories.clear();
      addFiles();
    }
  } else {
    const shared = placeOf(common);
    const shows = [`at ${shown(text(shared))}`];
    found.set(GIT_DIRECTORY, { what: [shared], shows, passes: null, goes: null });
    for (const { path } of registered.worktrees.slice(1)) {
      if (!list && path !== cwd) add("worktree", latin(path), { what: "", shows: "", passes: "added or removed" });
    }
    await readGitDirectory(common);
    // Not those of a submodule: each round makes its git directory again.
    for (const line of (await git(listsReplaceRefs(env))).toString("latin1").split("\n").filter(Boolean)) {
      const at = line.lastIndexOf(" ");
      const to = line.slice(at + 1);
      add("ref", line.slice(0, at), { what: to, shows: `on ${to}` });
    }
    await readFile(`${own}/config.worktree`, null);
    await addExcluded(common)
      .then(inTime)
      .catch((error: Error) => {
        // The limit names no file, and a long one here takes the time.
        const lines = `, at the lines of ${shown(text(named(`${common}/info/exclude`)))}`;
        const late = (said: string): string => said.replace(/ at its limit of [\d.]+s/, (limit) => limit + lines);
        error.message = late(error.message);
        // A stop shows the cause where there is one.
        if (typeof error.cause === "string") error.cause = late(error.cause);
        throw error;
      });
    // A person's own configuration counts by what it names where a turn can write, unless it is there itself.
    for (const setting of await settingsOf(git, here)) {
      if (setting.file !== null && inReach(setting.file)) await readFile(setting.file, null);
      else await take(setting, null);
    }
    for (const [name, value] of Object.entries(env)) {
      if (VARIABLES.test(name)) follow(name, latin(value ?? ""), "added or removed");
    }
    for (const [path, comes] of directories) await addDirectory(path, comes);
    addFiles();
  }
  return Object.fromEntries(
    [...found]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([label, { what, shows, passes, goes, whole }]) => {
        const hash = createHash("sha256").update(JSON.stringify(what)).digest("hex");
        const setting = { hash, shows: shows.join(", "), passes, goes };
        return [label, whole === undefined ? setting : { ...setting, whole }];
      }),
  );
}

/** True for a git directory: one that holds the file HEAD, which a submodule named HEAD has as a directory. */
const isRepository = (dir: string): boolean => contentOf(`${dir}/HEAD`).kind === "file";

/**
 * The git directories below `dir`, at any depth: a submodule's name can hold a `/`, and one holds its own submodules'. A
 * symbolic link is given as one and not followed: git makes none there, and it can lead anywhere. Throws where a directory
 * cannot be listed, since git goes into one all the same.
 */
function repositoriesBelow(dir: string, inTime: InTime): { dir: string; linked: boolean }[] {
  inTime();
  let entries: { name: string; path: string; linked: boolean }[];
  try {
    entries = readdirSync(bytes(dir), { encoding: "buffer", withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => {
        const name = entry.name.toString("latin1");
        return { name, path: `${dir}/${name}`, linked: entry.isSymbolicLink() };
      });
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw new Error(`git directory ${shown(text(dir))} is not listed (${code}), so no change in it would show`);
  }
  const below = isRepository(dir) ? entries.filter(({ name }) => name === "modules") : entries;
  return [
    ...(isRepository(dir) ? [{ dir, linked: false }] : []),
    ...below.flatMap(({ path, linked }) => (linked ? [{ dir: path, linked }] : repositoriesBelow(path, inTime))),
  ];
}

/** One of a repository's hooks or settings that is not as it was, by its name, and what it was and is, for people. */
export interface SettingChange {
  name: string;
  says: string;
}

/**
 * What of `after` is not as `before` holds it, by name. A round's start removes some of it (GitSetting.goes): `leaves` says
 * what of that is left out, "hooks" once a turn has ended that a round follows, and "all" where one was started. Files whose
 * names are the same for people are one change. A name is the one the record gave: a file that is there only now may have a
 * secret in its own.
 */
export function settingChanges(
  before: Readonly<Record<string, GitSetting>>,
  after: Readonly<Record<string, GitSetting>>,
  leaves: "nothing" | "hooks" | "all" = "nothing",
): SettingChange[] {
  const another = before[GIT_DIRECTORY]?.hash !== after[GIT_DIRECTORY]?.hash;
  const names = another ? [GIT_DIRECTORY] : [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  // The hooks that are gone with a directory that is another, or that nobody may list now, say nothing more than its name.
  const elsewhere = names
    .filter((name) => name.startsWith("git directory ") && before[name]?.hash !== after[name]?.hash)
    .map((name) => name.replace("directory", "hook").replace(/"$/, "/"));
  const changed = new Map<string, { was: string[]; is: string[] }>();
  for (const key of names) {
    const was = before[key];
    const is = after[key];
    if (was?.hash === is?.hash) continue;
    if (is === undefined && elsewhere.some((dir) => key.startsWith(dir))) continue;
    // One that goes and is then there for good, as a file that git no longer ignores, does not go any more.
    const goes = was === undefined ? is?.goes : is === undefined || is.goes === was.goes ? was.goes : null;
    if (leaves === "all" && goes) continue;
    if (leaves === "hooks" && goes === "hook") continue;
    if (was === undefined && is?.passes === "added or removed") continue;
    if (is === undefined && was?.passes) continue;
    const name = nameOf(key, was);
    const said = changed.get(name) ?? { was: [], is: [] };
    if (was !== undefined) said.was.push(was.shows);
    if (is !== undefined) said.is.push(is.shows);
    changed.set(name, said);
  }
  const says = (shows: readonly string[]): string => shows.join(", ") || "not there";
  return [...changed].map(([name, { was, is }]) => ({ name, says: `${name}: was ${says(was)}; is ${says(is)}` }));
}

/**
 * `env` in which git runs no command that an `ext::` URL names, wherever the URL is written: in `.gitmodules`, in any
 * configuration or in a submodule's. git allows that transport only where a setting or GIT_ALLOW_PROTOCOL says so.
 */
export function withoutCommandUrls(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const list = env.GIT_ALLOW_PROTOCOL?.split(":");
  const out = list?.includes("ext")
    ? { ...env, GIT_ALLOW_PROTOCOL: list.filter((name) => name !== "ext").join(":") }
    : env;
  return withSettings(out, [["protocol.ext.allow", "never"]]);
}
