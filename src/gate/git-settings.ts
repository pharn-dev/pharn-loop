import { createHash } from "node:crypto";
import { readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, relative } from "node:path";
import type { GitSetting } from "../driver/state.js";
import { judgeEnv, placeOnWay, withoutFetch, withSettings } from "../git.js";
import { shown } from "../text.js";
import type { RepositoryPlaces } from "../worktree-path.js";
import { readGit } from "./git-read.js";

// What the git that the setup and gate commands start reads of the repository and no commit holds: its hooks and its
// configuration, with the files they name (CORE-1577). They are part of what judges a run, as a test runner's settings are,
// and an agent turn or a test can write them. So the run records them just before its first agent turn, and holds them
// against the record after each agent turn and each gate command: a difference stops it `gate-command-changed`, by name,
// before any command runs with it. The setup command may write them, as an install of husky does, so the record is taken
// again after it. Nothing is turned off, and nothing in the repository is written.
//
// Every setting counts but those of HARMLESS: a list of the settings that name a program is never whole, and one that
// names none can also change what a gate command's git says, as `core.whitespace` does for `git diff --check`.

interface Harmless {
  key: RegExp;
  /** The values that are harmless: any when left out. */
  value?: RegExp;
  /** The changes that are: any when left out. A setting with one is on record, so any other change of it counts. */
  passes?: NonNullable<GitSetting["passes"]>;
}

/**
 * The settings whose change stops no run. Each says why its value names no program, no file that runs and no place code is
 * taken from, and why no gate command's git says anything else for it. What is unsure is not here: the run then stops, and
 * a person decides. git gives the first and the last part of a key in lower case.
 */
const HARMLESS: readonly Harmless[] = [
  // Text that git writes into a commit it makes, which a turn may give any commit of its own.
  { key: /^user\.(?:name|email)$/ },
  // Text for a person, which `git format-patch` puts into a cover letter.
  { key: /^branch\..+\.description$/s },
  // The name of a branch or a number that an editor or a hosting tool keeps for itself, as `vscode-merge-base` and
  // `gh-merge-base`: git reads none of them. No setting of git's own has a hyphen (test/unit/git-settings.test.ts).
  { key: /^branch\..+\.[a-z0-9]+(?:-[a-z0-9]+)+$/s },
  // Which branch another one tracks, as `git push -u`, `git switch` and `git branch -d` write it for a branch a person
  // works on beside the run. Only `<branch>@{upstream}`, and a `git pull` or `git push` on that branch, read it. For the
  // run's own branch it counts, since a gate command can compare with `@{upstream}` (gitSettings), and so does another
  // value for a branch that has one on record.
  { key: /^branch\..+\.(?:remote|merge|pushremote|rebase)$/s, passes: "added or removed" },
  // Where `git submodule` fetches a submodule from that had no such place yet, as `git submodule update --init` and
  // `git submodule add` write it. git checks out the commit the turn's commit records, by its id, and the driver holds
  // every object and file to it. A submodule's fetch starts no command of a URL (withoutCommandUrls), and no hook or program
  // that a repository it fetches from names.
  { key: /^submodule\..+\.url$/s, passes: "added" },
  // That git checks this submodule out too. `false` counts, and so does taking either away: less would then be checked.
  { key: /^submodule\..+\.active$/s, value: /^true$/, passes: "added" },
  // git-lfs writes these three by itself: the one version of its settings there is, which sign-in a server asks for, by
  // its name, and whether a push asks the server for locks. A `=` in the URL is not taken: see FORGED_LINE.
  { key: /^lfs\.repositoryformatversion$/, value: /^0$/ },
  { key: /^lfs\.[^=]+\.access$/s, value: /^(?:none|private|basic|negotiate|ntlm)$/ },
  { key: /^lfs\.[^=]+\.locksverify$/s, value: /^(?:true|false)$/ },
  // Whether git prints a hint, on standard error. Its own hints tell a person to set it.
  { key: /^advice\..+$/s, value: /^(?:true|false)$/ },
  // Whether `git pull` merges or rebases, and whether it makes a merge commit. `git pull` tells to set them.
  // `interactive`, which starts an editor, counts.
  { key: /^pull\.rebase$/, value: /^(?:true|false|merges)$/ },
  { key: /^pull\.ff$/, value: /^(?:true|false|only)$/ },
];

/**
 * A line of a value that a git-lfs before 3.8.1 takes for a setting of its own: it reads git's listing line by line, each
 * cut at its first `=`.
 */
const FORGED_LINE = /\n\s*[a-z0-9-]+\.[^\n=]*=/i;

/**
 * Which change of the setting `key`, of value `value`, stops no run, in a worktree on `branch`: "any", or as
 * GitSetting.passes says.
 */
export function harmlessChange(key: string, value: string, branch: string | null): "any" | GitSetting["passes"] {
  if (FORGED_LINE.test(value)) return null;
  const found = HARMLESS.find((harmless) => harmless.key.test(key) && (harmless.value?.test(value) ?? true));
  if (found === undefined) return null;
  return found.passes === undefined ? "any" : isOf(branch, key) ? null : found.passes;
}

/** True for a setting of the branch `branch`, and not of one whose name only starts so. */
const isOf = (branch: string | null, key: string): boolean =>
  branch !== null && key.slice(0, key.lastIndexOf(".")) === `branch.${branch}`;

/** What a file or a directory that a setting names may do when nothing else of it changes. */
const BY_A_SETTING = "added or removed";

/** The name of the git directory that all the others are read from: when it is another, nothing else says more. */
const GIT_DIRECTORY = "git directory of the worktree";

const INCLUDE = /^include(?:if\..*)?\.path$/s;
/** The settings and the variables that name a directory git takes hooks or programs from. */
const DIRECTORIES = /^(?:core\.hookspath|init\.templatedir|GIT_TEMPLATE_DIR|GIT_EXEC_PATH)$/;
/** The variables that can name a program: not one that names a configuration, which is read as one, or a trace git writes. */
const VARIABLES = /^(?:GIT_(?!CONFIG|TRACE)\w+|SSH_ASKPASS|EDITOR|VISUAL|PAGER)$/;
/** The settings that name a trace git writes, which is another file after each command. */
const TRACES = /^trace2\./;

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
 * The keys and the values that may hold a secret, as the token of an HTTP header or the password a helper prints: a stop
 * does not show the value, and the record does not hold it.
 */
const SECRET_KEY = /extraheader|cookie|(?<!ask)pass|token|secret|oauth/i;
const SECRET_VALUE = /authorization|bearer|passw|token|secret|\bgh[a-z]_/i;
/** `text` without the user, the password and the query of each URL in it, which can hold a key. */
const withoutCredentials = (text: string): string =>
  text.replace(/\/\/[^/@\s]*@/g, "//").replace(/(:\/\/[^\s?]*)\?[^\s'"]*/g, "$1?…");
const SHOWN_AT_MOST = 200;

/** What a stop shows of the value of the setting `key`, as text. */
function valueShown(key: string, value: string): string {
  if (SECRET_KEY.test(key) || SECRET_VALUE.test(value)) return "a value not shown, since it may hold a secret";
  const cut = withoutCredentials(text(value));
  return shown(cut.length > SHOWN_AT_MOST ? `${cut.slice(0, SHOWN_AT_MOST)}…` : cut);
}

interface Setting {
  /** The file it is in, null when it is in none. */
  file: string | null;
  key: string;
  value: string;
}

/** What git lists of its configuration at `cwd` with `args`. */
function settingsOf(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): Setting[] {
  const fields = readGit(cwd, env, ["config", "--null", "--show-origin", ...args, "--list"])
    .toString("latin1")
    .split("\0");
  const found: Setting[] = [];
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const [origin = "", record = ""] = fields.slice(at, at + 2);
    const line = record.indexOf("\n");
    const [key, value] = line === -1 ? [record, "true"] : [record.slice(0, line), record.slice(line + 1)];
    found.push({ file: origin.startsWith("file:") ? from(latin(cwd), origin.slice(5)) : null, key, value });
  }
  return found;
}

/**
 * The words of the command `value` that may name a file: as a shell takes them, and split at each quote and operator too,
 * for a command inside another; and `value` whole, for a program that no shell starts. A name alone at its start is one a
 * shell looks for on the PATH.
 */
function wordsOf(value: string, home: string): string[] {
  const command = value.replace(/^\s*!/, "").replace(/\$(?:HOME\b|\{HOME\})/g, () => home);
  const quoted = command.match(/(?:\\.|'[^']*'|"(?:\\.|[^"\\])*"|[^\s'"\\;&|()<>])+/gs) ?? [];
  const lists = [
    [command.trim()],
    quoted.map((word) =>
      word.replace(/'([^']*)'|\\(.)|"/gs, (_, literal?: string, next?: string) => literal ?? next ?? ""),
    ),
    command.split(/[\s'"`;&|(){}<>=]+/),
  ];
  const words = lists.flatMap((list) => list.filter((word, index) => word !== "" && (index > 0 || word.includes("/"))));
  return [...new Set(words.map((word) => fromHome(word, home)))];
}

const fromHome = (path: string, home: string): string => (path.startsWith("~/") ? `${home}${path.slice(1)}` : path);

/**
 * What a git started in the work tree at `cwd` with `env` reads of the repository and no commit holds, each by a name for
 * people: each hook, each setting but the harmless ones, and each file where a turn can write that a setting or a variable
 * names. That is in the repository's git directory, its main work tree and this one. With `before`, what this gave before a
 * setup command that may have written it, a setting that may go stays on record as it was: taken away before that command
 * and set to another value after it, it would else count as one that is new. Throws when git cannot say, and, but with
 * `before` null, which is a reading to compare, when a hook or a file cannot be read: what it then holds could change
 * unseen.
 */
export function gitSettings(
  cwd: string,
  env: NodeJS.ProcessEnv,
  before: Readonly<Record<string, GitSetting>> | null = {},
): Record<string, GitSetting> {
  const judged = withoutFetch(judgeEnv(env));
  // It makes `git config`, and no other command, read only the file it names.
  delete judged.GIT_CONFIG;
  const asked = ["--git-common-dir", "--absolute-git-dir", "--symbolic-full-name", "HEAD"];
  const answers = readGit(cwd, judged, ["rev-parse", "--path-format=absolute", ...asked])
    .toString("latin1")
    .split("\n");
  const [common = "", own = "", head = ""] = answers;
  if (answers.length !== 4) throw new Error("the path of the git directory has a line break");
  const branch = head.startsWith("refs/heads/") ? head.slice("refs/heads/".length) : null;
  const root = latin(cwd);
  const realRoot = placeOf(root);
  const home = latin(env.HOME ?? "");
  const main = dirname(common);
  const places: RepositoryPlaces = {
    checkout: cwd,
    gitDir: text(common),
    worktrees: [{ path: text(main), bare: basename(common) !== ".git" }],
  };
  const inReach = (path: string): boolean => placeOnWay(text(path), places) !== null;
  /** True for a path in this work tree that no link leads out of: a file there is the commit's, or goes at a round's start. */
  const inTree = (path: string): boolean => isBelow(root, path) && isBelow(realRoot, placeOf(path));

  const found = new Map<string, { what: unknown[]; shows: string[]; passes: GitSetting["passes"] }>();
  const add = (kind: string, name: string, what: unknown, shows: string, passes: GitSetting["passes"] = null): void => {
    const label = `git ${kind} ${shown(text(name))}`;
    const known = found.get(label) ?? { what: [], shows: [], passes };
    known.what.push([what, passes]);
    known.shows.push(shows);
    // One that is there twice may change only as both may.
    if (known.passes !== passes) known.passes = null;
    found.set(label, known);
  };
  /** Keeps from the record what cannot be read, for `why`: nothing would show that it changed. */
  const unread = (kind: string, path: string, why: string): void => {
    if (before !== null) throw new Error(`git ${kind} ${shown(text(path))} is ${why}, so no change of it would show`);
  };
  /** `path` as people read it: from the main work tree, or from this one. */
  const named = (path: string): string =>
    [main, root].filter((dir) => isBelow(dir, path)).map((dir) => relative(dir, path))[0] ?? path;
  /**
   * Adds where `path` leads, which is the same whether something is there or not, unless a symbolic link is on the way. One
   * that a setting names may come and go with it: the setting counts itself.
   */
  const addPlace = (kind: string, path: string, passes: GitSetting["passes"]): void => {
    const place = placeOf(path);
    add(kind, named(path), place, `at ${shown(text(place))}`, passes);
  };
  const files = new Map<string, { kind: string; comes: GitSetting["passes"] }>();
  const listed = new Set<string>();
  /** Keeps the files of the directory `path`, at any depth and through links, but git's own samples, as hooks. */
  const addDirectory = (path: string, passes: GitSetting["passes"]): void => {
    addPlace("directory", path, passes);
    if (contentOf(path).kind === "absent" || listed.has(placeOf(path))) return;
    listed.add(placeOf(path));
    try {
      for (const entry of readdirSync(bytes(path), { withFileTypes: true, encoding: "buffer" })) {
        const at = `${path}/${entry.name.toString("latin1")}`;
        if (contentOf(at).kind === "directory") addDirectory(at, null);
        else if (!entry.isFile() || !at.endsWith(".sample")) files.set(at, { kind: "hook", comes: null });
      }
    } catch (error) {
      // git starts a hook by its name, whoever may list the directory.
      const code = (error as NodeJS.ErrnoException).code ?? "unreadable";
      unread("directory", path, `not listed (${code})`);
      add("directory", named(path), code, `not listed (${code})`);
    }
  };

  const directories = new Map<string, GitSetting["passes"]>();
  /** Keeps what `value`, of the setting or variable `name`, names where a turn can write. `comes` is as take says. */
  const follow = (name: string, value: string, comes: GitSetting["passes"]): void => {
    if (TRACES.test(name)) return;
    if (DIRECTORIES.test(name)) {
      const path = from(root, fromHome(value, home));
      if (value !== "" && inReach(path) && directories.get(path) !== null) directories.set(path, comes);
      return;
    }
    // One that is not there counts as that: a turn could make it.
    for (const path of wordsOf(value, home).map((word) => from(root, word))) {
      const known = files.get(path);
      if (!inTree(path) && inReach(path) && known?.comes !== null) files.set(path, { kind: "file", comes });
    }
  };
  /**
   * Follows an include, or any other setting. What a setting on record names may come and go with it (BY_A_SETTING); what
   * one of a person's own configuration names may not, since nothing says that a turn did not set it there: `comes`.
   */
  const take = ({ file, key, value }: Setting, comes: GitSetting["passes"]): void => {
    if (!INCLUDE.test(key)) {
      follow(key, value, comes);
      return;
    }
    const at = from(file === null ? root : dirname(file), fromHome(value, home));
    if (!inReach(at)) {
      followOutside(at);
      return;
    }
    // One that is not there now can be once a command runs.
    const content = contentOf(at);
    if (content.kind === "absent") add("file", named(at), content.what, content.shows, comes);
    readSettings(at, comes);
  };
  /** What a file includes depends on the directory it is reached through, and two names of one lead to the same. */
  const identityOf = (path: string): string => `${placeOf(dirname(path))}/${basename(path)}`;
  const read = new Set<string>();
  /**
   * Follows what the file at `path`, outside the repository, includes and names in it, whatever its condition says: a
   * command can make another repository, where it holds. The file itself is a person's, and is not on record.
   */
  const followOutside = (path: string): void => {
    const known = identityOf(path);
    if (read.has(known) || contentOf(path).kind !== "file") return;
    read.add(known);
    try {
      for (const setting of settingsOf(cwd, judged, "--file", text(path))) take({ ...setting, file: path }, null);
    } catch {
      // git cannot parse it, so nothing that it names runs.
    }
  };
  /** Adds the settings of the file at `path`, and of those it includes, whatever their condition says. */
  const readSettings = (path: string, comes: GitSetting["passes"]): void => {
    const known = identityOf(path);
    if (read.has(known)) return;
    read.add(known);
    addPlace("file", path, comes);
    const content = contentOf(path);
    if (content.kind === "absent") return;
    let settings: Setting[] = [];
    try {
      if (content.kind === "file") settings = settingsOf(cwd, judged, "--file", text(path));
      else add("file", named(path), content.what, content.shows);
    } catch {
      // git cannot parse it: it counts as a whole.
      add("file", named(path), content.what, content.shows);
    }
    for (const setting of settings) {
      const passes = harmlessChange(setting.key, setting.value, branch);
      if (passes === "any") continue;
      const here = isOf(branch, setting.key) ? ", for the branch that is checked out" : "";
      const shows = `${valueShown(setting.key, setting.value)} in ${shown(text(named(path)))}${here}`;
      add(
        "setting",
        latin(withoutCredentials(text(setting.key))),
        [setting.key, placeOf(path), setting.value],
        shows,
        passes,
      );
      // A harmless one names no file that git runs.
      if (passes === null) take({ ...setting, file: path }, BY_A_SETTING);
    }
  };

  const shared = placeOf(common);
  found.set(GIT_DIRECTORY, { what: [shared], shows: [`at ${shown(text(shared))}`], passes: null });
  readSettings(`${common}/config`, null);
  for (const dir of new Set([common, own])) readSettings(`${dir}/config.worktree`, null);
  files.set(`${common}/info/attributes`, { kind: "file", comes: null });
  // A person's own configuration counts by what it names where a turn can write, unless it is there itself.
  for (const setting of settingsOf(cwd, judged)) {
    if (setting.file !== null && inReach(setting.file)) readSettings(setting.file, null);
    else take(setting, null);
  }
  for (const [name, value] of Object.entries(env)) if (VARIABLES.test(name)) follow(name, latin(value ?? ""), null);

  addDirectory(`${common}/hooks`, null);
  for (const [path, comes] of directories) addDirectory(path, comes);
  // What git ignores in this work tree goes at the start of each round, before any command.
  const hooks = [...files.keys()].filter(inTree);
  const ignored = new Set(hooks.length === 0 ? [] : ignoredOf(cwd, judged, hooks));
  for (const [path, { kind, comes }] of files) {
    if (ignored.has(path)) continue;
    const { kind: found, what, shows } = contentOf(path);
    if (found === "unreadable") unread(kind, path, shows);
    const place = placeOf(path);
    const through = place === path ? "" : ` at ${shown(text(place))}`;
    add(kind, named(path), [place, what], `${shows}${through}`, comes);
  }

  const out: Record<string, GitSetting> = {};
  for (const [label, { what, shows, passes }] of found) {
    out[label] = {
      hash: createHash("sha256").update(JSON.stringify(what)).digest("hex"),
      shows: shows.join(", "),
      passes,
    };
  }
  for (const [label, setting] of Object.entries(before ?? {})) {
    if (setting.passes === "added or removed" && !Object.hasOwn(out, label)) out[label] = setting;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** Those of `paths`, in the work tree at `cwd`, that git ignores. */
function ignoredOf(cwd: string, env: NodeJS.ProcessEnv, paths: readonly string[]): string[] {
  const input = Buffer.concat(paths.map((path) => bytes(`${path}\0`)));
  try {
    return readGit(cwd, env, ["check-ignore", "-z", "--stdin"], input).toString("latin1").split("\0").filter(Boolean);
  } catch {
    // git exits 1 when it ignores none of them.
    return [];
  }
}

/** One of a repository's hooks or settings that is not as it was, by its name, and what it was and is, for people. */
export interface SettingChange {
  name: string;
  says: string;
}

/** What of `after` is not as `before` holds it, by name: each change but those that stop no run. */
export function settingChanges(
  before: Readonly<Record<string, GitSetting>>,
  after: Readonly<Record<string, GitSetting>>,
): SettingChange[] {
  const another = before[GIT_DIRECTORY]?.hash !== after[GIT_DIRECTORY]?.hash;
  const names = another ? [GIT_DIRECTORY] : [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  return names.flatMap((name) => {
    const was = before[name];
    const is = after[name];
    if (was?.hash === is?.hash) return [];
    if (was === undefined && is?.passes !== null) return [];
    if (is === undefined && was?.passes === "added or removed") return [];
    return [{ name, says: `${name}: was ${was?.shows ?? "not there"}; is ${is?.shows ?? "not there"}` }];
  });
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
