import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  createReadStream,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createInflate } from "node:zlib";
import { CHECK_TIMEOUT_MS } from "../driver/gate-timeout.js";
import type { Shown, ShownRequest } from "../driver/ports.js";
import {
  gitProgram,
  judgeEnv,
  NO_FETCH,
  ownGitEnv,
  pathText,
  replacingEnv,
  shownEnv,
  withoutFetch,
  worktreeEnv,
} from "../git.js";
import { holdSignals } from "../process.js";
import { commonDirNamed, followed } from "../repository.js";
import { listsReplaceRefs, nulFields } from "./git-read.js";

// What git in the person's repository shows of the run's change, once the last check has passed (CORE-1534). The commit
// is what the gate judged, but the turns could write to the git directory: other content under the id of a file the
// commit holds, a replace ref, a commit-graph that gives a commit another tree, a tag with the branch's name. The
// driver's own reads pass all of that over, so a person's `git show`, checkout or merge would give code the gate never saw.
// The commit it reads is the one the run delivers, the squash, made before the look and moved to the branch after it: a turn
// can know that commit's id beforehand.
//
// Every copy the repository stores of an object of the two trees is hashed, loose, in each pack and in each alternate: which
// one a git picks depends on its version, its settings and what it read before. So is what git gives for each where an
// index over the packs, such as a multi-pack-index, can lead it elsewhere. A replace ref on one of them is found by its
// name, and by asking git; one that was there before the first turn counts as the person's. No ref may have a name that git
// takes for the commit's id. Then the change is read once as git reads it for a person: with their configuration and the
// commit-graph, by the branch's name.
//
// Nothing here writes to the repository. The commands are `rev-parse`, `rev-list`, `ls-tree`, `count-objects`,
// `for-each-ref`, `diff --raw` and `cat-file`: none starts a filter, a hook or a program of the configuration's, none ends with an automatic
// gc, and none fetches. They take no optional lock, and no index of the repository's: reading a split index sets the time of its
// shared file. What is made is in one temporary directory, which holds links to single files alone, never one to a
// directory: a removal that followed that one would delete a person's objects.

/**
 * The listing of a change by its files' modes and ids, whatever a person's configuration says of a diff. `git diff` and
 * not `git diff-tree`, which reads each commit's tree from the commit and passes the commit-graph over.
 */
const CHANGE = [
  "diff",
  "--raw",
  "-z",
  "--no-abbrev",
  "--no-ext-diff",
  "--no-textconv",
  "--no-relative",
  "--no-renames",
  "--ignore-submodules=none",
  // The file `diff.orderFile` names can be relative to a work tree, and git fails when it does not find it.
  `-O${devNull}`,
];

/** The mode `git diff` gives a file that is not there, and the one of a submodule, whose commit is not here. */
const NO_OBJECT = new Set(["000000", "160000"]);

/** How long the look waits for the end of a git it killed at its limit. */
const KILLED_WITHIN_MS = 2_000;

/** The limit every read shares, and the git that runs now, which a signal or the limit ends. */
interface Reading {
  at: number;
  message: string;
  ended: AbortSignal;
  running: ChildProcess | null;
}

/**
 * Reads what git in the repository whose git directory is `repository` shows of the change `base..commit`: see the port
 * `readAsShown`. Throws, with git's message, when git cannot say, and past `limitMs`, every read then ended.
 */
export async function readAsShown(
  inherited: NodeJS.ProcessEnv,
  repository: string,
  request: ShownRequest,
  limitMs: number = CHECK_TIMEOUT_MS,
): Promise<Shown> {
  const message = `reading the run's change as git shows it was ended at its limit of ${limitMs / 1000}s`;
  return await underLimit(limitMs, message, async (reading, scratch) => {
    const { reads, given } = readOnly(inherited, scratch);
    const judged = judgeEnv(given);
    const own = { ...ownGitEnv(judged), ...NO_FETCH, ...reads, GIT_DIR: dirname(request.objects) };
    const paths = await pathsOf(own, request, reading);
    // What a person's own replace refs lead to is hashed too: a turn could store other content there.
    const ids = new Set([...paths.keys(), ...Object.values(request.replaced)]);
    const mismatched = await falseCopies(repository, own, scratch, ids, reading);
    if (mismatched.length > 0) return { ...NOTHING, mismatched };
    const shownFor = await replacements(repository, given, [...paths.keys()], reading);
    // One the person's stood in for, and none does now, is shown as it is recorded.
    const replaced = [...paths].filter(([id]) => ![id, request.replaced[id]].includes(shownFor(id)));
    if (replaced.length > 0) return { ...NOTHING, replaced: replaced.map(([id, path]) => ({ id, path })) };
    const person = withoutFetch(shownEnv(given));
    const persons = { person, grafted: { ...person, GIT_GRAFT_FILE: given.GIT_GRAFT_FILE } };
    return { ...NOTHING, ...(await shownOtherwise(repository, own, withoutFetch(judged), persons, request, reading)) };
  });
}

/**
 * What `does` gives, with a temporary directory of its own to read in, which is then removed: every read of it is ended
 * past `limitMs`, with `message`, and by a signal, which then stops the driver.
 */
async function underLimit<T>(
  limitMs: number,
  message: string,
  does: (reading: Reading, scratch: string) => Promise<T>,
): Promise<T> {
  const scratch = mkdtempSync(join(tmpdir(), "pharn-loop-shown-"));
  const remove = (): void => {
    try {
      rmSync(scratch, { recursive: true, force: true });
    } catch {
      // Left in the temporary directory: nothing reads it again.
    }
  };
  const reading: Reading = {
    at: Date.now() + limitMs,
    message,
    ended: AbortSignal.timeout(limitMs),
    running: null,
  };
  const signals = holdSignals();
  signals.forward = (signal) => {
    reading.running?.kill("SIGKILL");
    remove();
    signals.stop(signal);
  };
  try {
    return await does(reading, scratch);
  } finally {
    remove();
    signals.forward = null;
    await signals.release();
  }
}

/** What is found in a repository that shows a person what the commit holds. */
const NOTHING: Shown = { mismatched: [], replaced: [], parents: null, name: null, taken: [], files: [] };

/** What a git runs with that is to write nothing, and `inherited` with it, for a git in the person's repository. */
function readOnly(inherited: NodeJS.ProcessEnv, scratch: string) {
  const reads = { GIT_OPTIONAL_LOCKS: "0", GIT_INDEX_FILE: join(scratch, "no-index") };
  const given: NodeJS.ProcessEnv = { ...worktreeEnv(inherited), ...reads };
  return { reads, given };
}

/** The milliseconds left for `reading`. Throws when there are none. */
function left(reading: Reading): number {
  const ms = reading.at - Date.now();
  if (ms <= 0) throw new Error(reading.message);
  return ms;
}

/** git's output for `args` in `cwd`, under the limit of `reading`. */
async function read(cwd: string, env: NodeJS.ProcessEnv, args: readonly string[], reading: Reading): Promise<Buffer> {
  const parts: Buffer[] = [];
  await ask(cwd, env, args, "", reading, (chunk) => parts.push(chunk));
  return Buffer.concat(parts);
}

/**
 * Runs git with `args` in `cwd`, `input` its standard input, and hands on each part of what it prints as it comes. Throws
 * what git said when it fails, and when the limit of `reading` or a signal ends it: the driver waits for no git here
 * without taking its signals.
 */
async function ask(
  cwd: string,
  env: NodeJS.ProcessEnv,
  args: readonly string[],
  input: string,
  reading: Reading,
  onChunk: (chunk: Buffer) => void,
): Promise<void> {
  const ms = left(reading);
  const child = spawn(gitProgram(env), args, { cwd, env, stdio: "pipe" });
  reading.running = child;
  let said = "";
  child.stderr.on("data", (chunk: Buffer) => {
    said += chunk.toString();
  });
  // A git that ends early closes its end: its exit says why.
  child.stdin.on("error", () => {});
  let failed: Error | null = null;
  let late = false;
  let timer: NodeJS.Timeout | undefined;
  const ended = new Promise<number | null>((settle) => {
    child.on("error", (error) => {
      // With no code: a stop would show that alone, which reads as a file that is not there (CORE-1659).
      failed = new Error(`git ${args[0]}: ${error.message}`);
    });
    child.on("close", settle);
    // The limit ends the wait too, not only git: nothing here waits on past it, should Node never tell of the end.
    timer = setTimeout(() => {
      late = true;
      child.on("exit", settle);
      child.kill("SIGKILL");
      child.stdout.destroy();
      timer = setTimeout(() => settle(null), KILLED_WITHIN_MS);
    }, ms);
  });
  child.stdin.end(input);
  try {
    child.stdout.on("data", onChunk);
    const code = await ended;
    if (late) throw new Error(reading.message);
    if (failed !== null) throw failed;
    if (code !== 0) throw new Error(`git ${args[0]}: ${said.trim() || `exited with ${code}`}`);
  } finally {
    clearTimeout(timer);
    child.kill("SIGKILL");
    reading.running = null;
  }
}

/**
 * Each object of the trees of the base and of the commit the run delivers, by its id, with the first path it has there,
 * and the commits with null, read from the driver's copy. Throws when the commit does not hold the tree the check judged.
 */
async function pathsOf(
  own: NodeJS.ProcessEnv,
  { base, tip, commit, objects }: ShownRequest,
  reading: Reading,
): Promise<Map<string, string | null>> {
  const cwd = dirname(objects);
  const paths = new Map<string, string | null>([base, tip, commit].map((id) => [id, null]));
  const trees = await read(cwd, own, ["rev-parse", ...[base, tip, commit].map((id) => `${id}^{tree}`)], reading);
  const [before = "", judged, delivered = ""] = trees.toString().split("\n");
  if (judged !== delivered) throw new Error(`the commit ${commit} does not hold the tree of ${tip}`);
  for (const id of [delivered, before]) {
    if (!paths.has(id)) paths.set(id, "");
    for (const { type, object, path } of entriesOf(await read(cwd, own, listsTree(id), reading))) {
      if (type !== "commit" && !paths.has(object)) paths.set(object, pathText(path));
    }
  }
  return paths;
}

/** What lists every entry of a tree, or of a commit's, the trees in it included. */
const listsTree = (treeish: string): string[] => ["ls-tree", "-r", "-t", "-z", "--full-tree", treeish];

/** The entries of such a listing: each one's type, id and path. */
function* entriesOf(listing: Buffer): Generator<{ type: string; object: string; path: Buffer }> {
  for (const entry of nulFields(listing)) {
    const tab = entry.indexOf(0x09);
    const [, type = "", object = ""] = entry.toString("latin1", 0, tab).split(" ");
    yield { type, object, path: entry.subarray(tab + 1) };
  }
}

/** How often git looks for a replace ref on the object that the last one led to, before it gives up with an error. */
const MAX_LOOKUPS = 5;

/**
 * The id of the object git shows in the place of the one it is asked for, by the replace refs of `listing`. git reads the
 * id at the start of the last part of a ref's name, in letters of either case, whatever comes before that part or after the
 * id in it, and passes over a name with none. For an object whose refs lead on past git's limit, or back to it, git shows
 * none: that is the id of zeros. Throws for two refs on one object, which every command of a person's git fails on.
 */
function replacedBy(listing: string): (id: string) => string {
  const refs = new Map<string, string>();
  for (const line of listing.split("\n")) {
    if (line === "") continue;
    const [name = "", to = ""] = line.split(" ");
    const id = basename(name).slice(0, to.length).toLowerCase();
    if (id.length < to.length || /[^0-9a-f]/.test(id)) continue;
    if (refs.has(id)) {
      throw new Error(`git here fails on two replace refs for ${id}, one of them ${JSON.stringify(name)}`);
    }
    refs.set(id, to);
  }
  return (id) => {
    let at = id;
    for (let lookup = 0; lookup < MAX_LOOKUPS; lookup++) {
      const to = refs.get(at);
      if (to === undefined) return at;
      at = to;
    }
    return noObject(id);
  };
}

/**
 * What `replacedBy` gives for the replace refs of `repository`, of which git itself is asked too for each of `ids`:
 * `for-each-ref` leaves out a ref that holds no id or leads to none, and git then fails on the object. `given` is what a
 * git there runs with.
 */
async function replacements(
  repository: string,
  given: NodeJS.ProcessEnv,
  ids: readonly string[],
  reading: Reading,
): Promise<(id: string) => string> {
  const judged = withoutFetch(judgeEnv(given));
  const listed = await read(repository, judged, listsReplaceRefs(given), reading);
  const shownFor = replacedBy(listed.toString("latin1"));
  // But for one it shows none for by what the listing says: git ends there, and would say nothing of the rest.
  const asked = ids.filter((id) => shownFor(id) !== noObject(id));
  const lost = await notGiven(repository, withoutFetch(replacingEnv(given)), asked, reading);
  // One the repository does not hold is no replace ref's doing.
  const gone = new Set(lost.length === 0 ? [] : await notGiven(repository, judged, lost, reading));
  const failing = new Set(lost.filter((id) => !gone.has(id)));
  return (id) => (failing.has(id) ? noObject(id) : shownFor(id));
}

/** The id of zeros, as long as `id`, which no object has. */
const noObject = (id: string): string => "0".repeat(id.length);

/** Those of `ids` for which git in `cwd`, with `env`, gives no object. */
async function notGiven(
  cwd: string,
  env: NodeJS.ProcessEnv,
  ids: readonly string[],
  reading: Reading,
): Promise<string[]> {
  const parts: Buffer[] = [];
  const input = ids.map((id) => `${id}\n`).join("");
  await ask(cwd, env, ["cat-file", "--batch-check", "--buffer"], input, reading, (chunk) => parts.push(chunk));
  const given = Buffer.concat(parts).toString("latin1").trimEnd().split("\n");
  if (given.length !== ids.length) throw new Error(`git cat-file: gave ${given.length} of ${ids.length} objects`);
  return ids.filter((_, at) => !/^[0-9a-f]+ [a-z]+ [0-9]+$/.test(given[at] ?? ""));
}

/**
 * The objects of the commit `base` that a replace ref stands in for in the repository, each by its id with the one git
 * shows for it. Read before a run's first agent turn: they count as the person's.
 */
export async function replacedObjects(
  inherited: NodeJS.ProcessEnv,
  repository: string,
  base: string,
  limitMs: number = CHECK_TIMEOUT_MS,
): Promise<Record<string, string>> {
  const message = `reading the replace refs was ended at its limit of ${limitMs / 1000}s`;
  return await underLimit(limitMs, message, async (reading, scratch) => {
    const { given } = readOnly(inherited, scratch);
    const env = withoutFetch(judgeEnv(given));
    const [, ids] = await objectsOf(repository, env, base, reading);
    const shownFor = await replacements(repository, given, [...ids], reading);
    return Object.fromEntries([...ids].map((id) => [id, shownFor(id)] as const).filter(([id, to]) => id !== to));
  });
}

/** What a person's git can find of a base that is not what the base holds: nothing when both are empty. */
export interface FalseInBase {
  /** The ids of its objects that a copy the repository stores holds with other content. */
  mismatched: string[];
  /** The files that git there shows otherwise than the base's own tree holds them, by a commit-graph. */
  files: string[];
}

/**
 * What the repository whose git directory is `repository` holds or shows otherwise of the commit `base`, whose commit and
 * trees the copy `objects` holds as they are recorded (CORE-1611). Every copy the repository stores is hashed, as the look
 * at the end does: which one git reads depends on what it read before, so a run could read the true one, pay its turns, and
 * stop there. Objects that a partial clone lacks are passed over. Throws when git cannot say, and past `limitMs`.
 */
export async function falseInBase(
  inherited: NodeJS.ProcessEnv,
  repository: string,
  { base, objects }: { base: string; objects: string },
  limitMs: number = CHECK_TIMEOUT_MS,
): Promise<FalseInBase> {
  const message = `hashing the objects of the base was ended at its limit of ${limitMs / 1000}s`;
  return await underLimit(limitMs, message, async (reading, scratch) => {
    const { reads, given } = readOnly(inherited, scratch);
    const copy = dirname(objects);
    const own = { ...ownGitEnv(judgeEnv(given)), ...NO_FETCH, ...reads, GIT_DIR: copy };
    const [tree, ids] = await objectsOf(copy, own, base, reading);
    const mismatched = await falseCopies(repository, own, scratch, ids, reading);
    if (mismatched.length > 0) return { mismatched, files: [] };
    // Against its own tree, as shownOtherwise reads the two commits: a commit-graph can give the base another one.
    const person = withoutFetch(shownEnv(given));
    const shown = changeOf(await read(repository, person, [...CHANGE, base, tree, "--"], reading));
    return { mismatched, files: [...shown.keys()].map((path) => pathText(Buffer.from(path, "latin1"))) };
  });
}

/** The id of the tree of the commit `base`, and the ids of all its objects, as git with `env` reads them in `cwd`. */
async function objectsOf(
  cwd: string,
  env: NodeJS.ProcessEnv,
  base: string,
  reading: Reading,
): Promise<[tree: string, ids: Set<string>]> {
  const tree = (await read(cwd, env, ["rev-parse", `${base}^{tree}`], reading)).toString().trim();
  const ids = new Set([base, tree]);
  for (const { type, object } of entriesOf(await read(cwd, env, listsTree(base), reading))) {
    if (type !== "commit") ids.add(object);
  }
  return [tree, ids];
}

/** The copies found in one object directory: the ids of all, and of those with other content or that cannot be read. */
interface Copies {
  held: Set<string>;
  wrong: Set<string>;
}

/**
 * Those of `ids` that `repository` or an alternate of its holds with other content, or in a form that cannot be read, in
 * any copy, or that git gives with other content through an index over the packs there. `own` reads no configuration.
 */
async function falseCopies(
  repository: string,
  own: NodeJS.ProcessEnv,
  scratch: string,
  ids: ReadonlySet<string>,
  reading: Reading,
): Promise<string[]> {
  const found = new Map<Buffer, Copies>();
  for (const directory of await objectDirectories(join(repository, "objects"), own, reading)) {
    found.set(directory, { held: new Set(), wrong: new Set() });
  }
  // The loose ones first: a person's `git gc` meanwhile moves an object from there to a pack, not the other way.
  for (const [directory, copies] of found) await hashLoose(directory, ids, copies, reading);
  const seen = new Set<string>();
  for (let fresh = true; fresh; ) {
    fresh = false;
    for (const [directory, copies] of found) {
      for (const pack of packsIn(directory)) {
        const name = pack.toString("latin1");
        if (seen.has(name)) continue;
        seen.add(name);
        fresh = true;
        // Lets a signal in, and the limit, also when no pack here holds one of the ids.
        await nextTurn();
        left(reading);
        await hashInPack(pack, ids, copies, own, scratch, reading);
      }
    }
  }
  // Each directory as git finds the objects there: it asks an index over the packs before any pack's own.
  const asked = [...ids];
  for (const [directory, { held, wrong }] of found) {
    if (!hasOtherIndex(directory)) continue;
    const env = { ...own, GIT_OBJECT_DIRECTORY: utf8(directory) };
    const { other, absent } = await otherContents(scratch, env, asked, reading);
    for (const at of other) wrong.add(asked[at] as string);
    for (const at of absent) if (held.has(asked[at] as string)) wrong.add(asked[at] as string);
  }
  return [...new Set([...found.values()].flatMap(({ wrong }) => [...wrong]))];
}

/** `path` with `end` after it, as bytes: an alternate's path need not be UTF-8. */
function withEnd(path: Buffer, end: string): Buffer {
  return Buffer.concat([path, Buffer.from(end)]);
}

/** `path` as the text an environment takes. Throws when its bytes are not UTF-8. */
function utf8(path: Buffer): string {
  const text = path.toString();
  if (!Buffer.from(text).equals(path))
    throw new Error(`the path ${JSON.stringify(pathText(path))} is not UTF-8, which is not read here`);
  return text;
}

/**
 * The object directory `objects` and its alternates, each once, as git lists them: it reads the files that name them, a
 * quoted entry and a relative one included, and follows one to the next, up to five deep.
 */
async function objectDirectories(objects: string, own: NodeJS.ProcessEnv, reading: Reading): Promise<Buffer[]> {
  const env = { ...own, GIT_OBJECT_DIRECTORY: objects };
  const counted = await read(dirname(objects), env, ["count-objects", "-v"], reading);
  const found = new Map<string, Buffer>();
  for (const line of [
    `alternate: ${Buffer.from(objects).toString("latin1")}`,
    ...counted.toString("latin1").split("\n"),
  ]) {
    if (!line.startsWith(ALTERNATE)) continue;
    const path = Buffer.from(unquoted(line.slice(ALTERNATE.length)), "latin1");
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat?.isDirectory() === true) found.set(`${stat.dev}:${stat.ino}`, path);
  }
  return [...found.values()];
}

const ALTERNATE = "alternate: ";
const ESCAPES: Record<string, string> = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r" };

/** `path`, each byte a character, as it was before git quoted it as a C string, which it does for one with a `"` first. */
function unquoted(path: string): string {
  if (!path.startsWith('"')) return path;
  return path.slice(1, -1).replace(/\\([0-7]{3}|.)/g, (_, code: string) => {
    if (code.length === 3) return String.fromCharCode(Number.parseInt(code, 8));
    return ESCAPES[code] ?? code;
  });
}

/** What `list` gives, or nothing when the directory it lists is not there. */
function orNone<T>(list: () => T[]): T[] {
  try {
    return list();
  } catch (error) {
    if (isGone(error)) return [];
    throw error;
  }
}

/** The ends of the names of the files that belong to one pack. */
const OF_ONE_PACK = /\.(?:pack|idx|rev|keep|mtimes|promisor|bitmap)$/;

/**
 * True when the packs of `directory` may have an index over them: the multi-pack-index, a chain of them, or a kind this
 * code does not know. Any name there that is not of one pack counts.
 */
function hasOtherIndex(directory: Buffer): boolean {
  return orNone(() => readdirSync(withEnd(directory, "/pack"), { encoding: "latin1" })).some(
    (name) => !OF_ONE_PACK.test(name) || name.startsWith("multi-pack-index"),
  );
}

/** Hashes each of `ids` that `directory` holds loose: the id is the hash of what the file inflates to. */
async function hashLoose(directory: Buffer, ids: ReadonlySet<string>, copies: Copies, reading: Reading): Promise<void> {
  for (const start of orNone(() => readdirSync(directory))) {
    // In lower case, and opened as git spells it: macOS finds `AB/` for `ab/`.
    const first = start.toLowerCase();
    if (!/^[0-9a-f]{2}$/.test(first)) continue;
    for (const name of orNone(() => readdirSync(withEnd(directory, `/${start}`)))) {
      const id = first + name.toLowerCase();
      if (!ids.has(id)) continue;
      left(reading);
      copies.held.add(id);
      if (!(await isItsIds(withEnd(directory, `/${first}/${id.slice(2)}`), id, reading))) copies.wrong.add(id);
    }
  }
}

/** True when the loose object at `path` hashes to `id`, or is gone: a person's `git gc` packed it. */
async function isItsIds(path: Buffer, id: string, reading: Reading): Promise<boolean> {
  let fd: number;
  try {
    // Without waiting: a FIFO at that path would hold the open.
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if (isGone(error)) return true;
    throw error;
  }
  if (!fstatSync(fd).isFile()) {
    closeSync(fd);
    return false;
  }
  const hash = hashOf(id);
  try {
    await pipeline(createReadStream("", { fd }), createInflate(), hash, { signal: reading.ended });
  } catch (error) {
    if (reading.ended.aborted) throw new Error(reading.message);
    // What does not inflate is not the object either.
    if (((error as NodeJS.ErrnoException).code ?? "").startsWith("Z_")) return false;
    throw error;
  }
  return hash.digest("hex") === id;
}

/** True when `error` says that a file or directory is not there. */
function isGone(error: unknown): boolean {
  const { code } = error as NodeJS.ErrnoException;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** The hash an id of the length of `id` is made with. */
function hashOf(id: string): ReturnType<typeof createHash> {
  return createHash(id.length === 64 ? "sha256" : "sha1");
}

/** The packs of the object directory `directory`, each by its path without its extension. */
function packsIn(directory: Buffer): Buffer[] {
  const place = withEnd(directory, "/pack");
  const names = orNone(() => readdirSync(place, { encoding: "buffer" }));
  const packs: Buffer[] = [];
  for (const name of names) {
    if (name.toString("latin1").endsWith(".idx"))
      packs.push(Buffer.concat([place, Buffer.from("/"), name.subarray(0, -4)]));
  }
  return packs;
}

/**
 * Hashes each of `ids` that `pack` holds. git reads them from that pack alone, through links to its two files in an object
 * directory of their own: with a second copy anywhere, it would choose. None when a person's `git gc` removed the pack
 * meanwhile: what it held is in another one.
 */
async function hashInPack(
  pack: Buffer,
  ids: ReadonlySet<string>,
  copies: Copies,
  own: NodeJS.ProcessEnv,
  scratch: string,
  reading: Reading,
): Promise<void> {
  const files = [".idx", ".pack"].map((end) => ({ end, path: withEnd(pack, end) }));
  const isThere = (): boolean => files.every(({ path }) => existsSync(path));
  if (!isThere()) return;
  try {
    const held = indexed(files[0]?.path as Buffer, ids);
    if (held.length === 0) return;
    const place = mkdtempSync(join(scratch, "pack-"));
    mkdirSync(join(place, "pack"));
    for (const { end, path } of files) symlinkSync(path, join(place, "pack", `one${end}`));
    const { other, absent } = await otherContents(scratch, { ...own, GIT_OBJECT_DIRECTORY: place }, held, reading);
    if (!isThere()) return;
    for (const id of held) copies.held.add(id);
    for (const at of [...other, ...absent]) copies.wrong.add(held[at] as string);
  } catch (error) {
    if (isThere()) throw error;
  }
}

/** The bytes at the start of a pack's index of version 2 and later: a file without them is of version 1. */
const INDEX_MAGIC = 0xff744f63;

/**
 * Those of `ids` that the pack index at `path` lists, found as git finds them: by a binary search in the part of its table
 * for the id's first byte. Asked here, since git prints one line for an id a pack does not list and for one it lists and
 * cannot read. Throws when the index is not one of version 1 or 2, or is cut short.
 */
function indexed(path: Buffer, ids: ReadonlySet<string>): string[] {
  const sorted = [...ids].sort();
  const width = (sorted[0] ?? "").length / 2;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const bytesAt = (offset: number, length: number): Buffer => {
      const bytes = Buffer.alloc(length);
      for (let got = 0; got < length; ) {
        const more = readSync(fd, bytes, got, length - got, offset + got);
        if (more === 0) throw new Error(`the pack index ${JSON.stringify(pathText(path))} is cut short`);
        got += more;
      }
      return bytes;
    };
    const head = bytesAt(0, 8);
    const second = head.readUInt32BE(0) === INDEX_MAGIC;
    if (second && head.readUInt32BE(4) !== 2)
      throw new Error(`the pack index ${JSON.stringify(pathText(path))} is of an unknown version`);
    const start = second ? 8 : 0;
    const counts = bytesAt(start, 256 * 4);
    // An entry of version 1 holds the object's offset before its id.
    const stride = second ? width : width + 4;
    const held: string[] = [];
    let first = -1;
    let table: Buffer = Buffer.alloc(0);
    for (const id of sorted) {
      const wanted = Buffer.from(id, "hex");
      const byte = wanted.readUInt8(0);
      if (byte !== first) {
        const from: number = byte === 0 ? 0 : counts.readUInt32BE((byte - 1) * 4);
        const to: number = counts.readUInt32BE(byte * 4);
        first = byte;
        table = bytesAt(start + counts.length + from * stride, Math.max(0, to - from) * stride);
      }
      let low = 0;
      let high = table.length / stride;
      while (low < high) {
        const middle = low + ((high - low) >> 1);
        const at = (middle + 1) * stride;
        const order = Buffer.compare(table.subarray(at - width, at), wanted);
        if (order === 0) {
          held.push(id);
          break;
        }
        if (order > 0) high = middle;
        else low = middle + 1;
      }
    }
    return held;
  } finally {
    closeSync(fd);
  }
}

/**
 * The run's branch when its name leads a person's git to anything but that branch, and the files of the two commits and of
 * the change `base..commit` that git shows a person otherwise than `own`, the driver's copy, records them. `judged` reads refs as they
 * are recorded, `person` as a person's git does, and `grafted` with their grafts file too.
 */
async function shownOtherwise(
  repository: string,
  own: NodeJS.ProcessEnv,
  judged: NodeJS.ProcessEnv,
  { person, grafted }: Record<"person" | "grafted", NodeJS.ProcessEnv>,
  { branch, base, tip, commit, objects }: ShownRequest,
  reading: Reading,
): Promise<Partial<Shown>> {
  // A run whose branch is not at its commit is not squashed, and its summary says so.
  const ref = `refs/heads/${branch}`;
  const at = (await read(repository, judged, ["for-each-ref", "--format=%(objectname)", ref], reading))
    .toString()
    .trim();
  if (at === tip || at === commit) {
    // By the ref too: a tag of that name on the same commit would still be there once the branch moves to the squash.
    const full = await read(repository, person, ["rev-parse", "--symbolic-full-name", branch], reading);
    const named = await read(repository, person, ["rev-parse", "--verify", `${branch}^{commit}`], reading);
    if (named.toString().trim() !== at || full.toString().trim() !== ref) return { name: named.toString().trim() };
  }
  const taken = await namedLike(repository, judged, commit, reading);
  if (taken.length > 0) return { taken };
  // The commit's parents decide what a merge brings in: one that takes another commit for the base can leave the change out.
  // With the grafts file too, as a person's git reads it, and without: git reads no commit-graph beside one.
  const parentsIn = async (cwd: string, env: NodeJS.ProcessEnv): Promise<string> =>
    (await read(cwd, env, ["rev-list", "--no-walk", "--parents", commit, "--"], reading)).toString().trim();
  const ownParents = await parentsIn(dirname(objects), own);
  for (const env of [person, grafted]) {
    const given = await parentsIn(repository, env);
    if (given !== ownParents) return { parents: given.slice(commit.length + 1) };
  }
  const recorded = changeOf(await read(dirname(objects), own, [...CHANGE, base, commit, "--"], reading));
  const shown = changeOf(await read(repository, person, [...CHANGE, base, commit, "--"], reading));
  const other = new Set<string>();
  for (const [path, entry] of recorded) if (shown.get(path) !== entry) other.add(path);
  for (const path of shown.keys()) if (!recorded.has(path)) other.add(path);
  // Each commit against its own tree too: a commit-graph that gives both another tree can leave the change as it is.
  const trees = await read(dirname(objects), own, ["rev-parse", `${base}^{tree}`, `${commit}^{tree}`], reading);
  for (const [at, tree] of trees.toString().trim().split("\n").entries()) {
    const against = [...CHANGE, at === 0 ? base : commit, tree, "--"];
    for (const path of changeOf(await read(repository, person, against, reading)).keys()) other.add(path);
  }
  const contents: { path: string; id: string }[] = [];
  for (const [path, entry] of recorded) {
    const [was = "", is = "", before = "", after = ""] = entry.split(" ");
    if (!NO_OBJECT.has(was)) contents.push({ path, id: before });
    if (!NO_OBJECT.has(is)) contents.push({ path, id: after });
  }
  const ids = contents.map(({ id }) => id);
  const given = await otherContents(repository, person, ids, reading);
  for (const at of [...given.other, ...given.absent]) other.add(contents[at]?.path as string);
  return { files: [...other].map((path) => pathText(Buffer.from(path, "latin1"))) };
}

/** The fewest characters git takes for the short form of an id: a ref with a shorter name stands in no id's place. */
const MIN_SHORT_ID = 4;

/**
 * The refs that git takes where a person names the commit `commit` by its id or a short form of it. `git push` and
 * `git checkout` look for a ref of that name first, and every command does for a short id (gitrevisions). Each place a bare
 * name is looked up in counts: `refs/`, the tags, the branches, the remotes, a remote's HEAD, and a file of the git
 * directory itself. In letters of either case: macOS finds a ref by either.
 */
async function namedLike(
  repository: string,
  judged: NodeJS.ProcessEnv,
  commit: string,
  reading: Reading,
): Promise<string[]> {
  const start = commit.slice(0, MIN_SHORT_ID);
  const places = ["refs/", "refs/tags/", "refs/heads/", "refs/remotes/"].map((place) => `${place}${start}*`);
  const patterns = [...places, `refs/remotes/${start}*/HEAD`];
  const listed = await read(
    repository,
    judged,
    ["for-each-ref", "--ignore-case", "--format=%(refname)", ...patterns],
    reading,
  );
  const files = readdirSync(repository, { withFileTypes: true }).filter((entry) => !entry.isDirectory());
  const names = [...listed.toString().split("\n"), ...files.map(({ name }) => name)];
  return names.filter((ref) => {
    const name = basename(ref.replace(/\/HEAD$/, "")).toLowerCase();
    return name.length >= MIN_SHORT_ID && commit.startsWith(name);
  });
}

/** What `git diff --raw -z` printed: each path, byte by byte, with its two modes and ids. */
function changeOf(raw: Buffer): Map<string, string> {
  const fields = nulFields(raw);
  const change = new Map<string, string>();
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const entry = (fields[at] as Buffer).toString("latin1", 1);
    change.set((fields[at + 1] as Buffer).toString("latin1"), entry.slice(0, entry.lastIndexOf(" ")));
  }
  return change;
}

/**
 * The places in `ids` of those whose object git in `cwd`, with `env`, gives with another content than the id's, and of those
 * it does not give. The contents are hashed as they come: they can be larger than the memory.
 */
async function otherContents(
  cwd: string,
  env: NodeJS.ProcessEnv,
  ids: readonly string[],
  reading: Reading,
): Promise<{ other: number[]; absent: number[] }> {
  const found = { other: [] as number[], absent: [] as number[] };
  if (ids.length === 0) return found;
  let at = 0;
  let line = Buffer.alloc(0);
  /** The object being read: its hash so far, and the bytes of its content, with the line feed after it, still to come. */
  let object: { hash: ReturnType<typeof createHash>; left: number } | null = null;
  const asks = ids.map((id) => `${id}\n`).join("");
  await ask(cwd, env, ["cat-file", "--batch", "--buffer"], asks, reading, (chunk) => {
    for (let rest = chunk; rest.length > 0; ) {
      if (object === null) {
        const end = rest.indexOf(0x0a);
        line = Buffer.concat([line, end === -1 ? rest : rest.subarray(0, end)]);
        if (end === -1) return;
        rest = rest.subarray(end + 1);
        const said = /^[0-9a-f]+ ([a-z]+) ([0-9]+)$/.exec(line.toString("latin1"));
        line = Buffer.alloc(0);
        if (said === null) found.absent.push(at++);
        else object = { hash: hashOf(ids[at] ?? "").update(`${said[1]} ${said[2]}\0`), left: Number(said[2]) + 1 };
        continue;
      }
      const part = rest.subarray(0, object.left);
      rest = rest.subarray(part.length);
      object.left -= part.length;
      object.hash.update(object.left === 0 ? part.subarray(0, -1) : part);
      if (object.left > 0) continue;
      if (object.hash.digest("hex") !== ids[at]) found.other.push(at);
      at++;
      object = null;
    }
  });
  if (at !== ids.length) throw new Error(`git cat-file: gave ${at} of ${ids.length} objects`);
  return found;
}

/**
 * The git directory that git in `repository`, the git directory the repository's worktrees share, or in a linked worktree
 * takes for that shared one in its place, or null when none does. A file `commondir` leads there: git writes one in each
 * `worktrees/<name>`, which names the repository's, and none beside the repository's own objects.
 */
export function otherGitDir(repository: string): string | null {
  const own = statSync(repository);
  const worktrees = join(repository, "worktrees");
  const linked = orNone(() => readdirSync(worktrees)).map((name) => join(worktrees, name));
  for (const gitDir of [repository, ...linked]) {
    const named = commonDirNamed(gitDir);
    if (named === null) continue;
    const { dev, ino } = statSync(named);
    if (dev !== own.dev || ino !== own.ino) return named;
  }
  return null;
}

/**
 * The `.git` of each of `worktrees`, linked worktrees of the repository whose git directory is `gitDir`, that leads to no
 * worktree of it (CORE-1611): any git a person starts there, `git status` too, runs what another repository's configuration
 * names. One that is not there is passed over: the worktree was removed.
 */
export function ledAway(gitDir: string, worktrees: readonly string[]): string[] {
  const own = join(realpathSync(gitDir), "worktrees");
  return worktrees
    .map((path) => join(path, ".git"))
    .filter((at) => {
      if (lstatSync(at, { throwIfNoEntry: false }) === undefined) return false;
      const leads = followed(at);
      // A symbolic link in place of the file is given as it is.
      return leads === null || !existsSync(leads) || dirname(realpathSync(leads)) !== own;
    });
}

/** The files of a git directory that shape what git there does, but the hooks: each by its path in it. */
const SHAPING = [
  "config",
  "config.worktree",
  "info/attributes",
  "info/grafts",
  "info/sparse-checkout",
  "objects/info/alternates",
];
/** The same, of a linked worktree alone: the rest is the repository's. */
const SHAPING_LINKED = ["config.worktree", "info/sparse-checkout"];

/**
 * The files of the git directory `gitDir` that shape what git there shows, checks out, merges, commits or pushes and that a
 * person's own tools write too, whose inode changed at `since` or later, a time in milliseconds: written, moved there or
 * made executable. By that time and not the content's, which a turn can set back. For a link, also when what it leads to
 * changed. The settings, the attributes, the grafts, the sparse checkout, the alternates, the settings of each linked
 * worktree but `own`, the run's, the resolutions git keeps for the same conflict again (`rr-cache/`), and the hooks; `hooks/` when a file there was added, renamed or removed. A place that
 * cannot be read is named as such: this never throws.
 */
export function writtenSince(gitDir: string, since: number, own?: string): string[] {
  const named: string[] = [];
  /** Names `path` when it changed; what `list` gives, or nothing when there is no such directory. */
  const read = <T>(path: string, does: () => T[]): T[] => {
    try {
      return orNone(does);
    } catch (error) {
      named.push(`${path} (cannot be read: ${(error as NodeJS.ErrnoException).code})`);
      return [];
    }
  };
  const changed = (path: string): boolean => {
    const at = join(gitDir, path);
    // Of what a link leads to, a file or a directory alone: a device, such as /dev/null, changes all the time.
    const stats = [...read(path, () => [lstatSync(at)]), ...read(path, () => [statSync(at)])];
    return stats.some(
      (stat) => (stat.isFile() || stat.isDirectory() || stat.isSymbolicLink()) && stat.ctimeMs >= since,
    );
  };
  for (const path of SHAPING) if (changed(path)) named.push(path);
  for (const name of read("worktrees", () => readdirSync(join(gitDir, "worktrees")).sort())) {
    if (name === own) continue;
    for (const file of SHAPING_LINKED) {
      const path = join("worktrees", name, file);
      if (changed(path)) named.push(path);
    }
  }
  // What git resolves a coming conflict with: each conflict has a directory there, with its files.
  const resolutions = read("rr-cache", () => readdirSync(join(gitDir, "rr-cache"))).flatMap((name) => {
    const path = join("rr-cache", name);
    return [path, ...read(path, () => readdirSync(join(gitDir, path))).map((file) => join(path, file))];
  });
  if (["rr-cache", ...resolutions].some(changed)) named.push("rr-cache/");
  if (changed("hooks")) named.push("hooks/");
  for (const name of read("hooks", () => readdirSync(join(gitDir, "hooks")).sort())) {
    const path = join("hooks", name);
    if (changed(path)) named.push(path);
  }
  return [...new Set(named)];
}
