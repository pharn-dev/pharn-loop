// What the copy of a run's objects costs (CORE-1344): `git pack-objects | git index-pack` of the base's and the head's
// trees into a new object directory, as the check makes it (src/objects.ts, built in dist/), against re-hashing the same
// objects where they are (the design that was not taken), and the round's removal and `reset --hard` it adds to. Each
// is timed three times and printed as the fastest and the slowest. It prints the table's row for the whole trees, for
// the commits and trees alone, which the driver copies after each step it compares (CORE-1384), and for the objects new
// since the base only, which is what a copy kept from one round to the next would add.
//
// Run, after `pnpm build`:
//   node measurements/object-copy.mjs <repo> <base> <head> [--round <work>] [--alternatives]
//     --round <work>   also times the round's removal and `reset --hard`, in a worktree of a shared clone in <work>,
//                      which must not be there yet and is removed
//     --alternatives   also times `git fsck`, `git rev-list --objects --verify-objects`, re-hashing every commit
//                      reachable from <head>, and `git merge-base`
//   node measurements/object-copy.mjs --generate <dir> [--files 80000] [--mean 12000] [--commits 1000000]
//     builds <dir>/tree, a base commit of <files> source-like files of <mean> bytes on average and a head commit that
//     changes 20, adds 5 and deletes 2, and <dir>/history, <commits> commits in a line, with git fast-import. Each is
//     the same for the same arguments. It prints the commands that measure them.
//   node measurements/object-copy.mjs --two-copies <dir>
//     builds two repositories in <dir> that hold one id twice, loose and in a pack of two objects, one copy with the
//     id's content and one with other content, each way round, and prints which content three reads of the id get:
//     `git cat-file blob <id>`, `git cat-file --batch` asked that id first, `git cat-file --batch` asked the pack's
//     other object first, and `git cat-file --batch` asked a loose object first. It uses the `git` of the PATH, so run
//     it once per version.
// It never writes to <repo>: its reads there run with no lazy fetch and no transport allowed, as the copy's do. No GIT_
// variable of the environment reaches git.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { deflateSync } from "node:zlib";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    round: { type: "string" },
    alternatives: { type: "boolean", default: false },
    generate: { type: "string" },
    files: { type: "string", default: "80000" },
    mean: { type: "string", default: "12000" },
    commits: { type: "string", default: "1000000" },
    "two-copies": { type: "string" },
  },
});

const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8", maxBuffer: 1 << 30 });

if (values.generate !== undefined) {
  const dir = resolve(values.generate);
  if (existsSync(dir)) throw new Error(`${dir} is there already`);
  mkdirSync(dir, { recursive: true });
  await generateTree(join(dir, "tree"), Number(values.files), Number(values.mean));
  await generateHistory(join(dir, "history"), Number(values.commits));
  const script = "node measurements/object-copy.mjs";
  console.log(`${script} ${join(dir, "tree")} main~1 main --round ${join(dir, "work")} --alternatives`);
  console.log(`${script} ${join(dir, "history")} main~1 main --alternatives`);
  process.exit(0);
}

if (values["two-copies"] !== undefined) {
  const dir = resolve(values["two-copies"]);
  if (existsSync(dir)) throw new Error(`${dir} is there already`);
  console.log(git(process.cwd(), "--version").trim());
  console.log(
    "| Loose copy | Packed copy | `cat-file blob <id>` | `--batch`, the id first | `--batch`, after the pack's other object | `--batch`, after a loose object |",
  );
  console.log("| --- | --- | --- | --- | --- | --- |");
  for (const looseIsTrue of [true, false]) {
    const at = join(dir, looseIsTrue ? "loose-true" : "loose-other");
    const reads = twoCopies(at, looseIsTrue);
    const loose = looseIsTrue ? "the id's content" : "other content";
    const packed = looseIsTrue ? "other content" : "the id's content";
    console.log(`| ${loose} | ${packed} | ${reads.join(" | ")} |`);
  }
  process.exit(0);
}

/**
 * A repository at `at` that holds the id of the blob "true\n" twice: loose, and in a pack beside the blob "beside\n".
 * The loose copy holds "true\n" when `looseIsTrue`, else "other\n", and the packed one the other way round. Returns
 * which content each read of the id gets: "the loose", "the packed", or what git said.
 */
function twoCopies(at, looseIsTrue) {
  git(process.cwd(), "init", "--quiet", at);
  const write = (content) =>
    execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: at, env, input: content, encoding: "utf8" }).trim();
  const id = write("true\n");
  const other = write("other\n");
  const beside = write("beside\n");
  const alone = write("alone\n");
  const objects = join(at, ".git", "objects");
  const looseFile = (blob) => join(objects, blob.slice(0, 2), blob.slice(2));
  const prefix = join(objects, "pack", "pack");
  // The pack holds `beside` and the id: the true blob, or the other one, renamed in the pack's index.
  const packed = looseIsTrue ? other : id;
  const name = execFileSync("git", ["pack-objects", "-q", prefix], {
    cwd: at,
    env,
    input: `${packed}\n${beside}\n`,
    encoding: "utf8",
  }).trim();
  if (looseIsTrue) renameInIndex(`${prefix}-${name}.idx`, other, id);
  for (const blob of [other, beside]) rmSync(looseFile(blob), { force: true });
  // The loose copy: the true blob, or the other content stored under the id.
  if (!looseIsTrue) {
    chmodSync(looseFile(id), 0o644);
    writeFileSync(looseFile(id), deflateSync(Buffer.from("blob 6\0other\n")));
  }
  const looseHolds = looseIsTrue ? "true\n" : "other\n";
  const said = (content) => (content === looseHolds ? "the loose" : content === "beside\n" ? "?" : "the packed");
  const read = (args, input) => {
    const result = spawnSync("git", args, { cwd: at, env, input, encoding: "utf8" });
    return result.status === 0 ? result.stdout : `fails: ${result.stderr.trim()}`;
  };
  const blob = read(["cat-file", "blob", id]);
  const first = read(["cat-file", "--batch"], `${id}\n`).split("\n").slice(1, 2).join("\n");
  const after = read(["cat-file", "--batch"], `${beside}\n${id}\n`).split("\n").slice(4, 5).join("\n");
  const afterLoose = read(["cat-file", "--batch"], `${alone}\n${id}\n`).split("\n").slice(4, 5).join("\n");
  return [blob, `${first}\n`, `${after}\n`, `${afterLoose}\n`].map((content) =>
    content.startsWith("fails") ? content : said(content),
  );
}

/**
 * Rewrites a version 2 pack index so that it names `from` as `to`: the names stay sorted, with their CRCs and offsets,
 * the fan-out table follows, and the checksum is computed again. The pack itself is not changed.
 */
function renameInIndex(path, from, to) {
  const index = readFileSync(path);
  const count = index.readUInt32BE(8 + 255 * 4);
  const names = 8 + 256 * 4;
  const crcs = names + count * 20;
  const offsets = crcs + count * 4;
  const entries = [];
  for (let at = 0; at < count; at++) {
    const id = index.toString("hex", names + at * 20, names + at * 20 + 20);
    entries.push({
      id: id === from ? to : id,
      crc: index.subarray(crcs + at * 4, crcs + at * 4 + 4),
      offset: index.subarray(offsets + at * 4, offsets + at * 4 + 4),
    });
  }
  entries.sort((a, b) => (a.id < b.id ? -1 : 1));
  const out = Buffer.from(index);
  for (let byte = 0; byte < 256; byte++) {
    out.writeUInt32BE(
      entries.filter((entry) => Number.parseInt(entry.id.slice(0, 2), 16) <= byte).length,
      8 + byte * 4,
    );
  }
  entries.forEach((entry, at) => {
    Buffer.from(entry.id, "hex").copy(out, names + at * 20);
    entry.crc.copy(out, crcs + at * 4);
    entry.offset.copy(out, offsets + at * 4);
  });
  createHash("sha1")
    .update(out.subarray(0, out.length - 20))
    .digest()
    .copy(out, out.length - 20);
  chmodSync(path, 0o644);
  writeFileSync(path, out);
}

const [repoArg, base, head] = positionals;
if (repoArg === undefined || base === undefined || head === undefined) {
  throw new Error("usage: object-copy.mjs <repo> <base> <head> [--round <work>] [--alternatives]");
}
const repo = resolve(repoArg);
const { copyRepositoryObjects } = await import("../dist/objects.js");
const { NO_FETCH } = await import("../dist/git.js");
/** The environment of every read of <repo>: a partial clone fetches nothing for an object it lacks. */
const reads = { ...env, ...NO_FETCH };
/** git's output for `args` in <repo>, with nothing fetched. */
const source = (...args) => execFileSync("git", args, { cwd: repo, env: reads, encoding: "utf8", maxBuffer: 1 << 30 });
const common = source("rev-parse", "--path-format=absolute", "--git-common-dir").trim();
const format = source("rev-parse", "--show-object-format").trim() === "sha256" ? "sha256" : "sha1";

/** The fastest and the slowest of three runs of `measured`, which may be async, in seconds. */
async function timed(measured) {
  const runs = [];
  for (let at = 0; at < 3; at++) {
    const start = performance.now();
    await measured();
    runs.push((performance.now() - start) / 1000);
  }
  const [low, high] = [Math.min(...runs), Math.max(...runs)];
  const shown = (seconds) => (seconds < 1 ? seconds.toFixed(2) : seconds.toFixed(1));
  return shown(low) === shown(high) ? `${shown(low)} s` : `${shown(low)}–${shown(high)} s`;
}

/** The ids `rev-list` lists for `args`, without a missing one. */
function listed(...args) {
  return source("rev-list", "--objects", "--no-object-names", "--missing=print", ...args)
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith("?"));
}

/** Re-hashes `ids` as `git cat-file --batch` gives them, where they are, and returns how many did not match. */
function rehash(ids) {
  if (ids.length === 0) return Promise.resolve(0);
  return new Promise((done, failed) => {
    const child = spawn("git", ["cat-file", "--batch"], { cwd: repo, env: reads, stdio: ["pipe", "pipe", "inherit"] });
    let header = Buffer.alloc(0);
    let hash = null;
    let id = "";
    let left = 0;
    let trailer = false;
    let bad = 0;
    const finish = () => {
      if (hash.digest("hex") !== id) bad++;
      hash = null;
      trailer = true;
    };
    child.stdout.on("data", (chunk) => {
      let at = 0;
      while (at < chunk.length) {
        if (trailer) {
          at++;
          trailer = false;
        } else if (hash === null) {
          const end = chunk.indexOf(10, at);
          if (end === -1) {
            header = Buffer.concat([header, chunk.subarray(at)]);
            return;
          }
          const [oid, type, size] = Buffer.concat([header, chunk.subarray(at, end)])
            .toString("latin1")
            .split(" ");
          header = Buffer.alloc(0);
          at = end + 1;
          id = oid;
          left = Number(size);
          hash = createHash(format).update(`${type} ${left}\0`);
          if (left === 0) finish();
        } else {
          const take = Math.min(left, chunk.length - at);
          hash.update(chunk.subarray(at, at + take));
          at += take;
          left -= take;
          if (left === 0) finish();
        }
      }
    });
    child.on("error", failed);
    child.on("close", (code) => (code === 0 ? done(bad) : failed(new Error(`git cat-file exited ${code}`))));
    child.stdin.end(ids.map((id) => `${id}\n`).join(""));
  });
}

/**
 * Copies `ids` with the same two commands and options as the copy, for a list that is not whole trees, into a new bare
 * repository of <repo>'s object format in the temporary directory. An empty list copies nothing.
 */
async function copyIds(ids) {
  if (ids.length === 0) return;
  const to = mkdtempSync(join(tmpdir(), "object-copy-"));
  git(to, "init", "--quiet", "--bare", `--object-format=${format}`, to);
  try {
    const pack = spawn("git", ["pack-objects", "--stdout", "--delta-base-offset", "-q"], {
      cwd: repo,
      env: reads,
      stdio: ["pipe", "pipe", "inherit"],
    });
    const index = spawn("git", ["index-pack", "--stdin"], {
      cwd: to,
      env: { ...reads, GIT_DIR: to },
      stdio: ["pipe", "ignore", "inherit"],
    });
    pack.stdout.pipe(index.stdin);
    pack.stdin.end(ids.map((id) => `${id}\n`).join(""));
    const codes = await Promise.all([pack, index].map((child) => new Promise((done) => child.on("close", done))));
    if (codes.some((code) => code !== 0))
      throw new Error(`git pack-objects | git index-pack exited ${codes.join(", ")}`);
  } finally {
    rmSync(to, { recursive: true, force: true });
  }
}

const both = [...listed("--no-walk", base, head), ...source("rev-list", `${base}..${head}`).split("\n")].filter(
  Boolean,
);
const sizes = source("ls-tree", "-r", "-l", "--full-tree", head)
  .split("\n")
  .filter(Boolean)
  .map((line) => Number(line.split(/\s+/)[3]) || 0);
const files = sizes.length;
const megabytes = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`;
const packed = Number(/size-pack: (\d+)/.exec(source("count-objects", "-v"))?.[1] ?? 0) * 1024;

/** The time of the copy of the base's and the head's trees: whole, or, with `blobs` false, without their files. */
const copyOf = (blobs) =>
  timed(async () => {
    const commits = [base, head].map((name) => source("rev-parse", name).trim());
    const made = await copyRepositoryObjects(env, common, commits, [], undefined, blobs);
    made.remove();
    if (made.mismatched.length > 0) throw new Error(`the copy names ${made.mismatched.length} objects`);
    // A copy that lacks objects the repository does not hold, as a partial clone may, is not the copy measured.
    if (made.missing.length > 0) throw new Error(`the repository lacks ${made.missing.length} objects of the trees`);
  });
const copy = await copyOf(true);
const inPlace = await timed(async () => {
  if ((await rehash(both)) > 0) throw new Error("an object does not hash to its id");
});

let round = "";
if (values.round !== undefined) {
  const work = resolve(values.round);
  if (existsSync(work)) throw new Error(`${work} is there already`);
  mkdirSync(work, { recursive: true });
  try {
    git(work, "clone", "--quiet", "--no-checkout", "--shared", repo, "repo");
    const root = join(work, "worktree");
    git(join(work, "repo"), "worktree", "add", "--quiet", "--detach", root, source("rev-parse", head).trim());
    round = await timed(() => {
      for (const name of readdirSync(root))
        if (name !== ".git") rmSync(join(root, name), { recursive: true, force: true });
      rmSync(git(root, "rev-parse", "--path-format=absolute", "--git-path", "index").trim(), { force: true });
      git(root, "reset", "--hard", "--quiet");
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const name = basename(repo);
const cells = [name, files.toLocaleString("en"), both.length.toLocaleString("en")];
cells.push(
  `${megabytes(sizes.reduce((sum, size) => sum + size, 0))} (${megabytes(packed)} packed)`,
  copy,
  inPlace,
  round,
);
console.log(`| ${cells.join(" | ")} |`.replace("|  |", "| |"));

/** The size of the objects `ids` together. */
function sizeOf(ids) {
  // Nothing asked, for an empty range: git answers a blank line as a missing object.
  if (ids.length === 0) return 0;
  const input = ids.map((id) => `${id}\n`).join("");
  const options = { cwd: repo, env: reads, input, encoding: "utf8", maxBuffer: 1 << 30 };
  return spawnSync("git", ["cat-file", "--batch-check=%(objectsize)"], options)
    .stdout.split("\n")
    .filter(Boolean)
    .reduce((sum, size) => sum + Number(size), 0);
}

// The commits and trees alone: what the driver compares after a step.
const trees = listed("--no-walk", "--filter=blob:none", base, head);
const treesCopy = await copyOf(false);
console.log(
  `| ${name}, commits and trees alone | – | ${trees.length.toLocaleString("en")} | ${megabytes(sizeOf(trees))} | ${treesCopy} | – | – |`,
);

// The objects new since the base only: what a copy kept from one round to the next would add.
const fresh = listed(`${base}..${head}`);
const freshCopy = await timed(() => copyIds(fresh));
const freshRehash = await timed(async () => {
  if ((await rehash(fresh)) > 0) throw new Error("an object does not hash to its id");
});
console.log(
  `| ${name}, objects new since the base only | – | ${fresh.length} | ${megabytes(sizeOf(fresh))} | ${freshCopy} | ${freshRehash} | – |`,
);

if (values.alternatives) {
  const fsck = await timed(() => source("fsck", "--no-dangling", "--no-progress"));
  const verify = await timed(() => source("rev-list", "--objects", "--verify-objects", "--no-walk", base, head));
  const commits = source("rev-list", head).split("\n").filter(Boolean);
  const everyCommit = await timed(async () => {
    if ((await rehash(commits)) > 0) throw new Error("a commit does not hash to its id");
  });
  const mergeBase = await timed(() => source("merge-base", base, head));
  console.log(`git fsck: ${fsck}`);
  console.log(`git rev-list --objects --verify-objects, both trees: ${verify}`);
  console.log(
    `re-hashing every commit reachable from ${head} (${commits.length.toLocaleString("en")}): ${everyCommit}`,
  );
  console.log(`git merge-base: ${mergeBase}`);
}

/** A seeded random number in [0, 1): the same arguments build the same repository. */
function seeded(start) {
  let seed = start;
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Starts `git fast-import` in a new repository at `dir`, and returns a write that waits for the pipe, and its end. */
function fastImport(dir) {
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", dir], { env });
  const child = spawn("git", ["fast-import", "--quiet", "--done"], {
    cwd: dir,
    env,
    stdio: ["pipe", "inherit", "inherit"],
  });
  const write = (bytes) => new Promise((done) => (child.stdin.write(bytes) ? done() : child.stdin.once("drain", done)));
  const end = () =>
    new Promise((done, failed) => {
      child.on("close", (code) => (code === 0 ? done() : failed(new Error(`git fast-import exited ${code}`))));
      child.stdin.end("done\n");
    });
  return { write, end };
}

async function generateTree(dir, count, mean) {
  const random = seeded(42);
  const words = Array.from({ length: 3000 }, (_, at) => `w${((at * 2654435761) % 1e9).toString(36)}`);
  const word = () => words[Math.floor(random() * words.length)];
  const content = (bytes) => {
    const lines = [];
    for (let size = 0; size < bytes; ) {
      const line = `  const ${word()} = ${word()}(${word()}, ${Math.floor(random() * 1000)});\n`;
      lines.push(line);
      size += line.length;
    }
    return Buffer.from(lines.join(""));
  };
  // Exponential sizes, of `mean` bytes on average and 200 at least.
  const size = () => Math.max(200, Math.round(-Math.log(1 - random()) * mean));
  const path = (at) => `src/m${Math.floor(at / 400)}/d${Math.floor(at / 20) % 20}/f${at}.js`;
  const { write, end } = fastImport(dir);
  const blob = async (mark, body) => {
    await write(`blob\nmark :${mark}\ndata ${body.length}\n`);
    await write(body);
    await write("\n");
  };
  for (let at = 0; at < count; at++) await blob(at + 1, content(size()));
  const ident = "a <a@a> 1766000000 +0000";
  await write(`commit refs/heads/main\nmark :${count + 1}\ncommitter ${ident}\ndata 4\nbase\n`);
  for (let at = 0; at < count; at++) await write(`M 100644 :${at + 1} ${path(at)}\n`);
  await write("\n");
  const changed = Array.from({ length: 20 }, () => Math.floor(random() * count));
  const marks = [];
  for (let at = 0; at < 25; at++) {
    await blob(count + 2 + at, content(size()));
    marks.push(count + 2 + at);
  }
  await write(`commit refs/heads/main\nmark :${count + 27}\ncommitter ${ident}\ndata 4\nhead\nfrom :${count + 1}\n`);
  for (const [at, file] of changed.entries()) await write(`M 100644 :${marks[at]} ${path(file)}\n`);
  for (let at = 20; at < 25; at++) await write(`M 100644 :${marks[at]} src/new/f${at}.js\n`);
  await write(`D ${path(1)}\nD ${path(2)}\n\n`);
  await end();
}

async function generateHistory(dir, count) {
  const { write, end } = fastImport(dir);
  for (let at = 1; at <= count; at++) {
    const body = `change ${at}\n`;
    const message = `commit ${at}`;
    await write(
      `commit refs/heads/main\ncommitter a <a@a> ${1500000000 + at * 60} +0000\ndata ${message.length}\n${message}\n`,
    );
    await write(`M 100644 inline f.txt\ndata ${body.length}\n${body}\n`);
  }
  await end();
}
