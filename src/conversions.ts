import { basename } from "node:path";
import type { Conversions } from "./driver/state.js";

// What a run records of the filters its base's own `.gitattributes` name (CORE-1369), and of the Git LFS and git-crypt of
// git's configuration outside the repository (CORE-1393): which programs git runs for them, and which files of the base
// its checkout wrote as other bytes. `git.ts` reads and applies the record. The functions
// here only read text.
//
// Only the filters that Git LFS and git-crypt set up themselves are recorded, and so run in a round. A filter may run
// anything, and what it runs may be a file an agent turn can write: a script of the repository, one in its git directory,
// as transcrypt's is, or a module an interpreter finds in the work tree, as `python -m nbstripout` does. So it does not matter which
// configuration defines the filter, nor whether its command names a file of the repository. Such a file could write the work tree after a
// round's checkout was read back, and the gate would run other code than the commit holds.

/** The record of a run whose base names no filter, and whose git has no Git LFS or git-crypt set up outside the repository. */
export const NO_CONVERSIONS: Conversions = { filters: {}, files: {}, keys: {} };

/** The keys of a filter driver whose values run a program, or make one that fails, or none, fatal. */
export const FILTER_KEYS = ["clean", "smudge", "process", "required"];

/** The name and the last part of a `filter.<name>.<key>` whose key is one of FILTER_KEYS, or null for any other key. */
export function filterKey(key: string): { name: string; part: string } | null {
  const last = key.lastIndexOf(".");
  if (!key.startsWith("filter.") || last < "filter.".length) return null;
  const part = key.slice(last + 1);
  return FILTER_KEYS.includes(part) ? { name: key.slice("filter.".length, last), part } : null;
}

/** One record of a listing `git config --null --show-scope --get-regexp` writes. A key with no value is true. */
export interface ConfigRecord {
  scope: string;
  key: string;
  value: string;
}

/** The records of `listing`, each `<scope>\0<key>\n<value>\0`, or `<scope>\0<key>\0` for a key with no value, in order. */
export function configRecords(listing: string): ConfigRecord[] {
  const fields = listing.split("\0");
  const found: ConfigRecord[] = [];
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const record = fields[at + 1] ?? "";
    const line = record.indexOf("\n");
    const [key, value] = line === -1 ? [record, "true"] : [record.slice(0, line), record.slice(line + 1)];
    found.push({ scope: fields[at] ?? "", key, value });
  }
  return found;
}

/** What `git config --get-regexp` is asked for: each setting filterSettings, lfsSettings, transportSettings and lfsConfig read. */
export const PROGRAM_SETTINGS = "^(filter\\.|lfs\\.|credential\\.|core\\.(sshcommand|askpass|sharedrepository)$)";

/** True for a scope that is the repository's own configuration, which an agent turn can write. */
export const isOwnScope = (scope: string): boolean => scope === "local" || scope === "worktree";

/** The program of a Git LFS extension, which git-lfs starts for each file it cleans, or whose pointer names it. */
const LFS_EXTENSION = /^lfs\.extension\.(.+)\.(?:clean|smudge)$/i;

/** The settings of git-lfs that name a program it downloads a missing object with, or say to use one. */
const LFS_TRANSFER = /^lfs\.(?:customtransfer\..+|(?:.+\.)?standalonetransferagent)$/i;

/** The settings of git that name a program git-lfs starts to reach a server, but the credential helpers. */
const TRANSPORT = /^core\.(?:sshcommand|askpass)$/i;

const CREDENTIAL_HELPER = /^credential\.(?:.+\.)?helper$/i;

/**
 * Every setting a git-lfs of the driver's reads (lfsConfig): where its objects are, for whom it writes one, and the files
 * whose pointer it leaves in place. None names a program or a server.
 */
const LFS_READS = [
  "core.sharedrepository",
  "lfs.storage",
  "lfs.fetchinclude",
  "lfs.fetchexclude",
  "lfs.skipdownloaderrors",
];

/** Those of LFS_READS that git-lfs takes from a `.lfsconfig` too. */
const LFS_COMMITTED = LFS_READS.slice(2);

/**
 * Each key of `listing` that `pins` holds of and the repository's own configuration sets, with the last value git's other
 * configuration gives it, or an empty one.
 */
function pinned(listing: string, pins: (key: string) => boolean): [string, string][] {
  const outer = new Map<string, string>();
  const own = new Set<string>();
  for (const { scope, key, value } of configRecords(listing)) {
    if (!pins(key)) continue;
    if (isOwnScope(scope)) own.add(key);
    else outer.set(key, value);
  }
  return [...own].map((key) => [key, outer.get(key) ?? ""]);
}

/**
 * The settings that keep git-lfs from starting a program an agent turn can set or change, from a listing of
 * PROGRAM_SETTINGS (configRecords). An extension, whatever configuration names it, runs `copy`, a program that prints what
 * it reads, so git-lfs writes the pointer it writes with no extension: git-lfs starts one each time it cleans a file, and
 * what it runs may be a file of the work tree, as a filter's may (CORE-1393). A custom transfer agent only the repository's
 * own configuration names is none (CORE-1380).
 */
export function lfsSettings(listing: string, copy: string): [key: string, value: string][] {
  const keys = new Set(configRecords(listing).map(({ key }) => key));
  return [
    ...[...keys].filter((key) => LFS_EXTENSION.test(key)).map((key): [string, string] => [key, copy]),
    ...pinned(listing, (key) => LFS_TRANSFER.test(key)),
  ];
}

/**
 * The settings that keep git-lfs, when it downloads an object the repository lacks, from starting the ssh, the askpass or
 * the credential helper only the repository's own configuration names (CORE-1380). An empty helper drops those before it,
 * so git's other ones follow it.
 */
export function transportSettings(listing: string): [key: string, value: string][] {
  const settings = pinned(listing, (key) => TRANSPORT.test(key));
  const helpers = configRecords(listing).filter(({ key }) => CREDENTIAL_HELPER.test(key));
  if (!helpers.some(({ scope }) => isOwnScope(scope))) return settings;
  const outer = helpers.filter(({ scope }) => !isOwnScope(scope));
  return [...settings, ["credential.helper", ""], ...outer.map(({ key, value }): [string, string] => [key, value])];
}

/**
 * The settings that leave git-lfs no server and no transfer agent (CORE-1531). The empty URL is one no
 * `url.<base>.insteadOf` rewrites, as a turn could have it rewrite any other. An agent needs no server, so it is off too,
 * but for one of a key that the empty URL matches, `lfs./.standalonetransferagent`: that key wins. They go after
 * lfsSettings and transportSettings, since the last value of a key counts.
 */
export const NO_LFS_DOWNLOAD: readonly (readonly [key: string, value: string])[] = [
  ["lfs.url", ""],
  ["lfs.standalonetransferagent", ""],
];

/**
 * The configuration a git-lfs that the driver's git starts reads in place of git's own: LFS_READS alone, as `listing` sets
 * them (configRecords), after `committed`, the listing of the `.lfsconfig` of the commit that is checked out, which git-lfs
 * finds in the work tree only once git wrote it. No setting that names a program or a server is among them, so git-lfs
 * runs no extension and no transfer agent, and downloads nothing (CORE-1531), whatever any configuration says, then or
 * once the checkout has written a file that one includes. `lfs.url` is there, empty, since git-lfs takes that one from a
 * `.lfsconfig` too, and so is each of LFS_COMMITTED that nothing sets: git-lfs reads the `.lfsconfig` in the work tree as
 * well, which can be a link, or include a file, that no commit holds (CORE-1602). In a `submodule`, what its own configuration says of LFS_COMMITTED does not count: an agent turn can
 * write it, nothing holds it against a record before the round, and the round takes it out right after its checkout, so a
 * file would be left as its pointer for the gate alone (CORE-1602). In the project's own a change stops the run (CORE-1577).
 * Throws for a value with a line break: before 3.8.1 git-lfs takes what follows one for a setting of its own.
 */
export function lfsConfig(listing: string, committed = "", submodule = false): string {
  const last = new Map([...LFS_COMMITTED].map((key) => [key, key === "lfs.skipdownloaderrors" ? "false" : ""]));
  for (const { key, value } of configRecords(committed)) if (LFS_COMMITTED.includes(key)) last.set(key, value);
  for (const { scope, key, value } of configRecords(listing)) {
    const counts = !(submodule && isOwnScope(scope) && LFS_COMMITTED.includes(key));
    if (LFS_READS.includes(key) && counts) last.set(key, value);
  }
  const line = ([key, value]: [key: string, value: string]): string => {
    if (/[\n\ufffd]/.test(value))
      throw new Error(`${key} has a line break, or a byte that is not UTF-8, in git's configuration`);
    const [section, name] = key.split(".");
    return `[${section}]\n\t${name} = "${value.replace(/["\\]/g, "\\$&")}"\n`;
  };
  return [["lfs.url", ""] as [string, string], ...last].map(line).join("");
}

/** The name git gave a submodule's git directory, in the directory `modules/` that `submodule.<name>.gitdir` says. */
const GIT_DIR_NAME = /(?:^|\/)modules\/((?!\.{1,2}$)[^/]+)$/s;

/**
 * The settings that keep `git submodule update` from starting a program only the repository's own configuration names, from
 * a listing of `submodule.<name>.update`, `submodule.<name>.gitdir` and `core.fsmonitor` (CORE-1375): the value git's other
 * configuration gives, else a plain checkout and no fsmonitor. An `update` that is no command, such as `none`, stays. A
 * `gitdir` is the one of its name under the directory `modules` gives: the name git encoded there (`foo%2fbar`), else the
 * submodule's.
 */
export function setupSettings(listing: string, modules: () => string): [key: string, value: string][] {
  const last = new Map(configRecords(listing).map((record) => [record.key, record.value]));
  const off = pinned(
    listing,
    (key) => key === "core.fsmonitor" || (key.endsWith(".update") && last.get(key)?.startsWith("!") === true),
  );
  const gitDirs = [...last.keys()].filter((key) => key.endsWith(".gitdir"));
  return [
    ...off.map(([key, value]): [string, string] => [
      key,
      key === "core.fsmonitor" || value !== "" ? value : "checkout",
    ]),
    ...gitDirs
      .map((key): [string, string] => {
        const name = GIT_DIR_NAME.exec(last.get(key) ?? "")?.[1] ?? key.slice("submodule.".length, -".gitdir".length);
        return [key, `${modules()}/${name}`];
      })
      .filter(([key, value]) => last.get(key) !== value),
  ];
}

/** The Git LFS extensions git's configuration sets a program of in `listing`: no round runs it (lfsSettings). */
export function lfsExtensions(listing: string): string[] {
  const names = configRecords(listing).flatMap(({ key }) => LFS_EXTENSION.exec(key)?.[1] ?? []);
  return [...new Set(names)].sort();
}

/**
 * The filters that write a file at a checkout, by the last value of each setting in `listing`, and that `recorded` leaves
 * out: no round runs them (filterSettings).
 */
export function filtersLeftOff(listing: string, recorded: Readonly<Record<string, string>>): Set<string> {
  const settings = Object.fromEntries(configRecords(listing).map(({ key, value }) => [key, value]));
  const names = Object.keys(settings).flatMap((key) => filterKey(key)?.name ?? []);
  return new Set(names.filter((name) => smudges(settings, name) && !smudges(recorded, name)));
}

/** The values git takes for true. It takes other numbers too: a filter `required` by one is only run once more. */
const GIT_TRUE = /^(?:true|yes|on|1)$/i;

/** The last value of each setting in `listing`. */
function lastValues(listing: string): Map<string, string> {
  return new Map(configRecords(listing).map(({ key, value }) => [key, value]));
}

/**
 * The program git cleans a file with, by the name of each filter that has one, by the last value of each setting in
 * `listing`. git reads no `clean` where a `process` is set, also one set to nothing.
 */
export function cleanPrograms(listing: string): Map<string, string> {
  const settings = lastValues(listing);
  const names = new Set([...settings.keys()].flatMap((key) => filterKey(key)?.name ?? []));
  const program = (name: string): string =>
    settings.get(`filter.${name}.process`) ?? settings.get(`filter.${name}.clean`) ?? "";
  return new Map([...names].map((name): [string, string] => [name, program(name)]).filter(([, value]) => value !== ""));
}

/**
 * The filters git cleans a file with (cleanPrograms), and whether each is `required`: git commits a file as it is when one
 * that is not fails, and only its standard error says so (CORE-1546).
 */
export function cleaningFilters(listing: string): Map<string, boolean> {
  const settings = lastValues(listing);
  const required = (name: string): boolean => GIT_TRUE.test(settings.get(`filter.${name}.required`) ?? "");
  return new Map([...cleanPrograms(listing).keys()].map((name) => [name, required(name)]));
}

/**
 * The names of the filters a configuration other than the repository's own sets in `listing`: the user's or the system's,
 * or a `-c` of the run's environment. Such a filter holds in each repository, a submodule's too.
 */
export function outerNames(listing: string): Set<string> {
  return new Set(
    configRecords(listing).flatMap(({ scope, key }) => (isOwnScope(scope) ? [] : (filterKey(key)?.name ?? []))),
  );
}

/**
 * The settings of the filters `recorded` holds, those a run recorded, that hold in a submodule whose configuration
 * `listing` is: as git's configuration outside a repository sets them, each program by the path the run recorded. The
 * values `recorded` has may be the superproject's own, such as those of `git lfs install --local --skip-smudge`, and git
 * runs none of them in a submodule.
 */
export function outerFilters(listing: string, recorded: Readonly<Record<string, string>>): Record<string, string> {
  const names = new Set(Object.keys(recorded).map((key) => filterKey(key)?.name));
  const programs = new Map<string, string>();
  for (const [key, value] of Object.entries(recorded)) {
    const program = filterKey(key)?.part === "required" ? "" : programOf(value);
    if (program !== "") programs.set(basename(program), program);
  }
  return known(
    [...outerNames(listing)].filter((name) => names.has(name)),
    configRecords(listing).filter(({ scope }) => !isOwnScope(scope)),
    (named) => programs.get(basename(named)) ?? null,
  );
}

/**
 * The names of the filters the text of a `.gitattributes` gives any pattern, `filter=<name>`, a macro's included. A
 * comment names none.
 */
export function namedFilters(attributes: string): string[] {
  const names = new Set<string>();
  for (const line of attributes.split("\n")) {
    if (line.trimStart().startsWith("#")) continue;
    for (const [, name = ""] of line.matchAll(/(?<=\s)filter=(\S+)/g)) names.add(name);
  }
  return [...names];
}

/** What git-lfs writes as each setting of its filter after its program (`lfs/attribute.go`), `required` aside. */
const LFS_COMMANDS: Readonly<Record<string, RegExp>> = {
  clean: /^ clean (?:-- )?%f$/,
  smudge: /^ smudge (?:--skip )?(?:-- )?%f$/,
  process: /^ filter-process(?: --skip)?$/,
};

/** What git-crypt writes as each setting of its filter after its program (`configure_git_filters` in `commands.cpp`). */
const GIT_CRYPT_COMMANDS: Readonly<Record<string, RegExp>> = {
  clean: /^ clean(?: --key-name=[A-Za-z0-9_-]+)?$/,
  smudge: /^ smudge(?: --key-name=[A-Za-z0-9_-]+)?$/,
};

/**
 * A program at the start of a command: its name alone or its absolute path, quoted or not, with nothing a shell reads. A
 * `%` is none of it: git writes a file's name in place of a `%f`, and inside these quotes a shell would read that name.
 */
const PROGRAM = /^(?:"([^"\\$`%\n]+)"|'([^'%\n]+)'|([\w./@+-]+))/;

/** The program at the start of the command `value`, without its quotes, or an empty text when PROGRAM finds none. */
function programOf(value: string): string {
  const match = value.match(PROGRAM);
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? "";
}

/**
 * `value`, when it is what the program `program` sets for `part`, with the program as the absolute path `find` gives it;
 * null for any other command, or when `find` gives none.
 */
function ownCommand(
  program: string,
  commands: Readonly<Record<string, RegExp>>,
  part: string,
  value: string,
  find: FindProgram,
): string | null {
  if (part === "required") return value;
  const named = programOf(value);
  const rest = value.slice(value.match(PROGRAM)?.[0].length ?? 0);
  if (named !== program && !(named.startsWith("/") && named.endsWith(`/${program}`))) return null;
  if (commands[part]?.test(rest) !== true) return null;
  const path = find(named);
  if (path === null) return null;
  if (path === named) return value;
  return /["\\$`%\n]/.test(path) ? null : `"${path}"${rest}`;
}

/**
 * The absolute path of a program a command names, by its name alone or by an absolute path, which it gives back; null when
 * there is none, or an agent turn could put another in its place.
 */
export type FindProgram = (named: string) => string | null;

/**
 * The settings git uses, the last value of each key in a listing of `^filter\\.`, of those of the filters `names` that Git
 * LFS and git-crypt set up themselves: `lfs`, and `git-crypt` or `git-crypt-<key name>`, each of whose settings is as the
 * program writes it. A program named without its path is recorded by the path `find` gives: found again on the PATH at a
 * round, it could be one a turn put in a directory that comes first. A filter with any other setting is left out as a
 * whole.
 */
export function knownFilters(names: readonly string[], listing: string, find: FindProgram): Record<string, string> {
  return known(names, configRecords(listing), find);
}

/** What knownFilters gives, from the records of a listing. */
function known(names: readonly string[], listed: readonly ConfigRecord[], find: FindProgram): Record<string, string> {
  const settings = new Map<string, string>();
  const unknown = new Set<string>();
  for (const { key, value } of listed) settings.set(key, value);
  const found: [key: string, value: string][] = [];
  for (const [key, value] of settings) {
    const parts = filterKey(key);
    if (parts === null || !names.includes(parts.name)) continue;
    const own =
      parts.name === "lfs"
        ? ownCommand("git-lfs", LFS_COMMANDS, parts.part, value, find)
        : isGitCrypt(parts.name)
          ? ownCommand("git-crypt", GIT_CRYPT_COMMANDS, parts.part, value, find)
          : null;
    if (own !== null) found.push([key, own]);
    else unknown.add(parts.name);
  }
  return Object.fromEntries(found.filter(([key]) => !unknown.has(filterKey(key)?.name ?? "")));
}

/** True when the settings `filters` give the filter `name` a program that writes a file at a checkout. */
export function smudges(filters: Readonly<Record<string, string>>, name: string): boolean {
  return ["smudge", "process"].some((part) => ownValue(filters, `filter.${name}.${part}`)?.trim());
}

/** `record[key]`, for an own key only: a path or a filter may be named `constructor`. */
export function ownValue<Value>(record: Readonly<Record<string, Value>>, key: string): Value | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** What every file git-crypt encrypts starts with. */
export const GIT_CRYPT_HEADER = Buffer.from("\0GITCRYPT\0", "latin1");

/** True for the filter `git-crypt unlock` defines, `git-crypt`, or `git-crypt-<key name>` for a named key. */
export function isGitCrypt(name: string): boolean {
  return name === "git-crypt" || name.startsWith("git-crypt-");
}

/**
 * The name of the key that the git-crypt filter `name` decrypts with, by its settings in `filters` (knownFilters):
 * `default` when its command names none. null for any other filter.
 */
export function gitCryptKey(filters: Readonly<Record<string, string>>, name: string): string | null {
  if (!isGitCrypt(name)) return null;
  const match = ownValue(filters, `filter.${name}.smudge`)?.match(/ smudge(?: --key-name=([A-Za-z0-9_-]+))?$/);
  return match === null || match === undefined ? null : (match[1] ?? "default");
}
