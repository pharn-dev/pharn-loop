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
  readFileSync,
  readSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { createInflate } from "node:zlib";
import { CHECK_TIMEOUT_MS } from "../driver/gate-timeout.js";
import type { Shown, ShownRequest } from "../driver/ports.js";
import { gitProgram, judgeEnv, NO_FETCH, ownGitEnv, pathText, withoutFetch, worktreeEnv } from "../git.js";
import { holdSignals } from "../process.js";
import { nulFields, readGit } from "./git-read.js";

// What git in the person's repository shows of the run's change, once the last check has passed (CORE-1534). The commit
// is what the gate judged, but the turns could write to the git directory: other content under the id of a file the
// commit holds, a replace ref, a commit-graph that gives a commit another tree, a tag with the branch's name. The
// driver's own reads pass all of that over, so a person's `git show`, checkout or merge would give code the gate never saw.
// Two reads find it. Every copy the repository stores of an object of the two trees is hashed, loose, in each pack and
// in each alternate: which one a git picks depends on its version, its settings and what it read before. And the change is
// read once as git reads it for a person: with their configuration, replace refs, grafts and the commit-graph, by the
// branch's name.
//
// Nothing here writes to the repository. The commands are `rev-parse`, `ls-tree`, `for-each-ref`, `diff --raw` and
// `cat-file`: none starts a filter, a hook or a program of the configuration's, none ends with an automatic gc, and none
// fetches. They take no optional lock, and no index of the repository's: reading a split index sets the time of its
// shared file. What is made is in one temporary directory, which holds links to single files alone, never one to a
// directory: a removal that followed that one would delete a person's objects.

/** What makes git take another object, parent or tree than the recorded one, which judgeEnv turns off with these. */
const RECORDED_ONLY = ["GIT_NO_REPLACE_OBJECTS", "GIT_GRAFT_FILE", "GIT_CONFIG_PARAMETERS"] as const;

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
    message: `reading the run's change as git shows it was ended at its limit of ${limitMs / 1000}s`,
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
    const reads = { GIT_OPTIONAL_LOCKS: "0", GIT_INDEX_FILE: join(scratch, "no-index") };
    const given: NodeJS.ProcessEnv = { ...worktreeEnv(inherited), ...reads };
    const judged = judgeEnv(given);
    const own = { ...ownGitEnv(judged), ...NO_FETCH, ...reads, GIT_DIR: dirname(request.objects) };
    const mismatched = await falseCopies(repository, own, scratch, request, reading);
    if (mismatched.length > 0) return { mismatched, name: null, files: [] };
    const person: NodeJS.ProcessEnv = { ...judged };
    for (const name of RECORDED_ONLY) {
      if (given[name] === undefined) delete person[name];
      else person[name] = given[name];
    }
    return { mismatched, ...(await shownOtherwise(repository, own, judged, withoutFetch(person), request, reading)) };
  } finally {
    remove();
    signals.forward = null;
    await signals.release();
  }
}

/** The milliseconds left for `reading`. Throws when there are none. */
function left(reading: Reading): number {
  const ms = reading.at - Date.now();
  if (ms <= 0) throw new Error(reading.message);
  return ms;
}

/** git's output for `args` in `cwd`, under the limit of `reading`. */
function read(cwd: string, env: NodeJS.ProcessEnv, args: readonly string[], reading: Reading): Buffer {
  return readGit(cwd, env, args, undefined, undefined, { ms: left(reading), message: reading.message });
}

/**
 * The ids of the objects of the trees of `base` and `commit`, and of the two commits, that `repository` or an alternate of
 * its also holds with other content, or in a form that cannot be read. `own` reads the driver's copy of the trees.
 */
async function falseCopies(
  repository: string,
  own: NodeJS.ProcessEnv,
  scratch: string,
  { base, commit, objects }: ShownRequest,
  reading: Reading,
): Promise<string[]> {
  const ids = new Set<string>();
  for (const id of [base, commit]) {
    ids.add(id);
    ids.add(
      read(dirname(objects), own, ["rev-parse", `${id}^{tree}`], reading)
        .toString()
        .trim(),
    );
    const tree = read(dirname(objects), own, ["ls-tree", "-r", "-t", "-z", "--full-tree", id], reading);
    for (const entry of nulFields(tree)) {
      const [, type = "", object = ""] = entry.toString("latin1", 0, entry.indexOf(0x09)).split(" ");
      if (type !== "commit") ids.add(object);
    }
  }
  const wrong = new Set<string>();
  // The loose ones first: a person's `git gc` meanwhile moves an object from there to a pack, not the other way.
  const directories = objectDirectories(join(repository, "objects"));
  for (const directory of directories) for (const id of await falseLoose(directory, ids, reading)) wrong.add(id);
  const seen = new Set<string>();
  for (let fresh = true; fresh; ) {
    fresh = false;
    for (const pack of directories.flatMap(packsIn)) {
      const name = pack.toString("latin1");
      if (seen.has(name)) continue;
      seen.add(name);
      fresh = true;
      for (const id of await falseInPack(pack, ids, own, scratch, reading)) wrong.add(id);
    }
  }
  return [...wrong];
}

/** `path` with `end` after it, as bytes: an alternate's path need not be UTF-8. */
function withEnd(path: Buffer, end: string): Buffer {
  return Buffer.concat([path, Buffer.from(end)]);
}

/** The object directory `objects` and its alternates, followed from one to the next as git does. */
function objectDirectories(objects: string): Buffer[] {
  // Each path is held byte by byte, as the file names it.
  const seen = new Set<string>();
  const pending = [Buffer.from(objects).toString("latin1")];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const directory = Buffer.from(next, "latin1");
    if (seen.has(next) || !existsSync(directory)) continue;
    seen.add(next);
    const file = withEnd(directory, "/info/alternates");
    for (const line of existsSync(file) ? readFileSync(file, "latin1").split("\n") : []) {
      if (line === "" || line.startsWith("#")) continue;
      // git reads such an entry C-quoted. Taken as it is written it would name no directory, and one would be passed over.
      if (line.startsWith('"')) throw new Error(`${pathText(file)} holds a quoted entry, which is not read here`);
      pending.push(resolve(next, line));
    }
  }
  return [...seen].map((path) => Buffer.from(path, "latin1"));
}

/** Those of `ids` whose loose file in `directory` is not theirs: the id is the hash of what the file inflates to. */
async function falseLoose(directory: Buffer, ids: ReadonlySet<string>, reading: Reading): Promise<string[]> {
  const wrong: string[] = [];
  for (const start of readdirSync(directory)) {
    // In lower case, and opened as git spells it: macOS finds `AB/` for `ab/`.
    const first = start.toLowerCase();
    if (!/^[0-9a-f]{2}$/.test(first)) continue;
    let names: string[];
    try {
      names = readdirSync(withEnd(directory, `/${start}`));
    } catch (error) {
      if (isGone(error)) continue;
      throw error;
    }
    for (const name of names) {
      const id = first + name.toLowerCase();
      if (ids.has(id) && !(await isItsIds(withEnd(directory, `/${first}/${id.slice(2)}`), id, reading))) wrong.push(id);
    }
  }
  return wrong;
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
  let names: Buffer[];
  try {
    names = readdirSync(place, { encoding: "buffer" });
  } catch (error) {
    if (isGone(error)) return [];
    throw error;
  }
  const packs: Buffer[] = [];
  for (const name of names) {
    if (name.toString("latin1").endsWith(".idx"))
      packs.push(Buffer.concat([place, Buffer.from("/"), name.subarray(0, -4)]));
  }
  return packs;
}

/**
 * Those of `ids` that `pack` holds with other content, or cannot give. git reads them from that pack alone, through links
 * to its two files in an object directory of their own: with a second copy anywhere, it would choose. None when a
 * person's `git gc` removed the pack meanwhile: what it held is in another one.
 */
async function falseInPack(
  pack: Buffer,
  ids: ReadonlySet<string>,
  own: NodeJS.ProcessEnv,
  scratch: string,
  reading: Reading,
): Promise<string[]> {
  const files = [".idx", ".pack"].map((end) => ({ end, path: withEnd(pack, end) }));
  const isThere = (): boolean => files.every(({ path }) => existsSync(path));
  if (!isThere()) return [];
  try {
    const held = indexed(files[0]?.path as Buffer, ids);
    if (held.length === 0) return [];
    const place = mkdtempSync(join(scratch, "pack-"));
    mkdirSync(join(place, "pack"));
    for (const { end, path } of files) symlinkSync(path, join(place, "pack", `one${end}`));
    const wrong = await otherContents(scratch, { ...own, GIT_OBJECT_DIRECTORY: place }, held, reading);
    return isThere() ? wrong.map((at) => held[at] as string) : [];
  } catch (error) {
    if (!isThere()) return [];
    throw error;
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
        if (more === 0) throw new Error(`the pack index ${pathText(path)} is cut short`);
        got += more;
      }
      return bytes;
    };
    const head = bytesAt(0, 8);
    const second = head.readUInt32BE(0) === INDEX_MAGIC;
    if (second && head.readUInt32BE(4) !== 2)
      throw new Error(`the pack index ${pathText(path)} is of an unknown version`);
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
 * The run's branch when its name leads a person's git to another commit, and the files of the change `base..commit` that
 * git shows a person otherwise than `own`, the driver's copy, records them. `judged` reads refs as they are recorded, and
 * `person` as a person's git does.
 */
async function shownOtherwise(
  repository: string,
  own: NodeJS.ProcessEnv,
  judged: NodeJS.ProcessEnv,
  person: NodeJS.ProcessEnv,
  { branch, base, commit, objects }: ShownRequest,
  reading: Reading,
): Promise<{ name: string | null; files: string[] }> {
  // A run whose branch is not at its commit stays green and is not squashed, and its summary says so.
  const ref = ["for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`];
  const delivered = read(repository, judged, ref, reading).toString().trim() === commit;
  if (delivered) {
    const named = ["rev-parse", "--verify", "--end-of-options", `${branch}^{commit}`];
    const at = read(repository, person, named, reading).toString().trim();
    if (at !== commit) return { name: at, files: [] };
  }
  const recorded = changeOf(read(dirname(objects), own, [...CHANGE, base, commit, "--"], reading));
  const shown = changeOf(read(repository, person, [...CHANGE, base, commit, "--"], reading));
  const other = new Set<string>();
  for (const [path, entry] of recorded) if (shown.get(path) !== entry) other.add(path);
  for (const path of shown.keys()) if (!recorded.has(path)) other.add(path);
  const contents: { path: string; id: string }[] = [];
  for (const [path, entry] of recorded) {
    const [was = "", is = "", before = "", after = ""] = entry.split(" ");
    if (!NO_OBJECT.has(was)) contents.push({ path, id: before });
    if (!NO_OBJECT.has(is)) contents.push({ path, id: after });
  }
  const ids = contents.map(({ id }) => id);
  for (const at of await otherContents(repository, person, ids, reading)) other.add(contents[at]?.path as string);
  return { name: null, files: [...other].map((path) => pathText(Buffer.from(path, "latin1"))) };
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
 * The places in `ids` of those whose object git in `cwd`, with `env`, gives with another content than the id's, or does not
 * give. The contents are hashed as they come: they can be larger than the memory.
 */
async function otherContents(
  cwd: string,
  env: NodeJS.ProcessEnv,
  ids: readonly string[],
  reading: Reading,
): Promise<number[]> {
  if (ids.length === 0) return [];
  const other: number[] = [];
  const ms = left(reading);
  const child = spawn(gitProgram(env), ["cat-file", "--batch", "--buffer"], { cwd, env, stdio: "pipe" });
  reading.running = child;
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    child.kill("SIGKILL");
  }, ms);
  let said = "";
  child.stderr.on("data", (chunk: Buffer) => {
    said += chunk.toString();
  });
  // A git that ends early closes its end: its exit says why.
  child.stdin.on("error", () => {});
  let failed: Error | null = null;
  const ended = new Promise<number | null>((settle) => {
    child.on("error", (error) => {
      failed = error;
    });
    child.on("close", settle);
  });
  child.stdin.end(ids.map((id) => `${id}\n`).join(""));
  try {
    let at = 0;
    let line = Buffer.alloc(0);
    /** The object being read: its hash so far, and the bytes of its content, with the line feed after it, still to come. */
    let object: { hash: ReturnType<typeof createHash>; left: number } | null = null;
    const next = (digest: string | null): void => {
      if (digest !== ids[at]) other.push(at);
      at++;
    };
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      for (let rest = chunk; rest.length > 0; ) {
        if (object === null) {
          const end = rest.indexOf(0x0a);
          line = Buffer.concat([line, end === -1 ? rest : rest.subarray(0, end)]);
          if (end === -1) break;
          rest = rest.subarray(end + 1);
          const found = /^[0-9a-f]+ ([a-z]+) ([0-9]+)$/.exec(line.toString("latin1"));
          line = Buffer.alloc(0);
          if (found === null) next(null);
          else object = { hash: hashOf(ids[at] ?? "").update(`${found[1]} ${found[2]}\0`), left: Number(found[2]) + 1 };
          continue;
        }
        const part = rest.subarray(0, object.left);
        rest = rest.subarray(part.length);
        object.left -= part.length;
        object.hash.update(object.left === 0 ? part.subarray(0, -1) : part);
        if (object.left > 0) continue;
        next(object.hash.digest("hex"));
        object = null;
      }
    }
    const code = await ended;
    if (late) throw new Error(reading.message);
    if (failed !== null) throw failed;
    if (code !== 0 || at !== ids.length) throw new Error(`git cat-file: ${said.trim() || `exited with ${code}`}`);
    return other;
  } finally {
    clearTimeout(timer);
    child.kill("SIGKILL");
    reading.running = null;
  }
}

/**
 * The files of the git directory `gitDir` that shape what git there shows, checks out, merges, commits or pushes and that
 * a person's own tools write too, each by its path in it: the settings, the attributes, the grafts, the sparse checkout,
 * the alternates and the hooks.
 */
function shapingFiles(gitDir: string): string[] {
  const inInfo = ["attributes", "grafts", "sparse-checkout"].map((name) => join("info", name));
  const hooks = join(gitDir, "hooks");
  const names = existsSync(hooks) ? readdirSync(hooks).sort() : [];
  const alternates = join("objects", "info", "alternates");
  return ["config", "config.worktree", ...inInfo, alternates, ...names.map((name) => join("hooks", name))];
}

/**
 * Those of `shapingFiles` whose inode changed at `since` or later, a time in milliseconds: written, moved there or made
 * executable. By that time and not the content's, which a turn can set back.
 */
export function writtenSince(gitDir: string, since: number): string[] {
  return shapingFiles(gitDir).filter((name) => {
    const stat = lstatSync(join(gitDir, name), { throwIfNoEntry: false });
    return stat !== undefined && stat.ctimeMs >= since;
  });
}
