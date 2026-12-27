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
//   node measurements/object-copy.mjs --submodule <dir> [--files 4000] [--mean 2500] [--before <dist>]
//     builds a repository in <dir> with a checked-out submodule of <files> files of <mean> bytes on average, and times
//     what the driver reads of it after a gate command, after an agent turn and after a later setup command, and after a
//     gate command once the run moved it, with the commit's copy of its objects for that round (CORE-1383). `--before`
//     names the dist/ of another build, such as one from before a change: each time is then taken with the one and the
//     other in turn, and a row is printed for each. A time is the median of 9, for a machine that does other work too.
//   node measurements/object-copy.mjs --entry <repo> [--setup <command>]
//     times what `run` does with the base before its first step, in a shared clone of <repo> in a temporary directory:
//     the new worktree made as before, and with the copy of the base's commit and trees that it is held against and that
//     the configuration is read from (CORE-1535). With `--setup`, also what that setup command reaches, in the submodules
//     too, which are checked out. Each time is the median of 9, taken with the one and the other in turn.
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
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { deflateSync } from "node:zlib";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    round: { type: "string" },
    alternatives: { type: "boolean", default: false },
    generate: { type: "string" },
    files: { type: "string" },
    mean: { type: "string" },
    commits: { type: "string", default: "1000000" },
    "two-copies": { type: "string" },
    submodule: { type: "string" },
    before: { type: "string" },
    entry: { type: "string" },
    setup: { type: "string" },
  },
});

const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8", maxBuffer: 1 << 30 });
const megabytes = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`;

if (values.generate !== undefined) {
  const dir = resolve(values.generate);
  if (existsSync(dir)) throw new Error(`${dir} is there already`);
  mkdirSync(dir, { recursive: true });
  await generateTree(join(dir, "tree"), Number(values.files ?? 80_000), Number(values.mean ?? 12_000));
  await generateHistory(join(dir, "history"), Number(values.commits));
  const script = "node measurements/object-copy.mjs";
  console.log(`${script} ${join(dir, "tree")} main~1 main --round ${join(dir, "work")} --alternatives`);
  console.log(`${script} ${join(dir, "history")} main~1 main --alternatives`);
  process.exit(0);
}

if (values.submodule !== undefined) {
  await submodule(resolve(values.submodule), Number(values.files ?? 4000), Number(values.mean ?? 2500));
  process.exit(0);
}

if (values.entry !== undefined) {
  await entry(resolve(values.entry), values.setup);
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

/**
 * Prints the row of a repository in `dir` with one checked-out submodule of `count` files of `mean` bytes on average, one
 * for each build: what the driver's comparisons cost there after each kind of step, each with a new copy of the
 * repository's trees, whose own time is not counted.
 */
async function submodule(dir, count, mean) {
  if (existsSync(dir)) throw new Error(`${dir} is there already`);
  const built = fileURLToPath(new URL("../dist", import.meta.url));
  const builds = [];
  for (const [name, dist] of [...(values.before === undefined ? [] : [["before", values.before]]), ["now", built]]) {
    const load = (file) => import(pathToFileURL(join(resolve(dist), file)).href);
    const git = (await load("git.js")).createGit(env);
    const gate = (await load("gate/watch.js")).createGateChangesPort(git);
    builds.push({ name, git, gate, copy: (await load("objects.js")).copyRepositoryObjects, cells: [] });
  }
  const origin = join(dir, "lib");
  await generateTree(origin, count, mean);
  const root = join(dir, "app");
  const lib = join(root, "lib");
  const identity = ["-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  const commit = (message) => {
    git(root, ...identity, "commit", "--quiet", "--all", "--message", message);
    return git(root, "rev-parse", "HEAD").trim();
  };
  git(dir, "init", "--quiet", "--initial-branch=main", root);
  writeFileSync(join(root, "package.json"), "{}\n");
  git(root, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", pathToFileURL(origin).href, "lib");
  git(lib, "checkout", "--quiet", "main~1");
  git(root, "add", "--all");
  const base = commit("base");
  const conversions = { filters: {}, files: {}, keys: {} };
  const watch = { scripts: ["test"], keys: [], files: ["*.sh"] };
  /** Adds to each build's cells the median of 9 times of `measured`, each with a new copy of the trees of `commits`. */
  const time = async (commits, measured) => {
    const runs = new Map(builds.map((build) => [build, []]));
    for (let at = 0; at < 9; at++) {
      for (const build of builds) {
        const made = await build.copy(env, join(root, ".git"), commits, [], undefined, false);
        const start = performance.now();
        await measured(build, made.objects);
        runs.get(build).push((performance.now() - start) / 1000);
        made.remove();
      }
    }
    for (const [build, times] of runs) build.cells.push(`${times.sort((a, b) => a - b)[4].toFixed(2)} s`);
  };
  const compareGate = ({ gate }, tree, objects) => {
    const changed = gate({ root, base, tree, watch, ignored: null, conversions, objects });
    if (changed.length > 0) throw new Error(`the gate's definition changed: ${changed.join(", ")}`);
  };
  /** The id of the work tree, once git trusts its indexes: not an entry as new as the index, as a checkout leaves it. */
  const settled = async () => {
    await new Promise((done) => setTimeout(done, 1500));
    git(root, "status");
    git(lib, "status");
    return builds[0].git.tree(root);
  };
  const tree = await settled();
  await time([base], (build, objects) => compareGate(build, tree, objects));
  await time([base], (build, objects) => {
    compareGate(build, tree, objects);
    build.git.unrecordedSubmodules(root, base, conversions, objects);
    build.git.notCheckedOut(root, base, {}, false, objects);
  });
  await time([base], (build, objects) => {
    build.git.notCheckedOut(root, base, {}, true, objects);
    const altered = Object.keys(build.git.alteredSubmodules(root, base, objects));
    if (altered.length > 0) throw new Error(`altered: ${altered.join(", ")}`);
  });
  git(lib, "checkout", "--quiet", "main");
  const turn = commit("turn");
  const moved = await settled();
  await time([base, turn], (build, objects) => compareGate(build, moved, objects));
  const libDir = git(lib, "rev-parse", "--absolute-git-dir").trim();
  const head = git(lib, "rev-parse", "HEAD").trim();
  await time([base], async (build) => (await build.copy(env, libDir, [head])).remove());
  const packed = Number(/size-pack: (\d+)/.exec(git(lib, "count-objects", "-v"))?.[1] ?? 0) * 1024;
  for (const { name, cells } of builds) {
    console.log(`| ${count.toLocaleString("en")}, ${name} | ${megabytes(packed)} | ${cells.join(" | ")} |`);
  }
}

/**
 * Prints the row of `repo`: what `run` does with the base before its first step, without and with the base's copy; with
 * `setup`, reading what that setup command reaches too, and then a row of what the driver reads of that again, once the
 * setup command has checked the submodules out in the run's worktree.
 */
async function entry(repo, setup) {
  const { createGit } = await import("../dist/git.js");
  const { copyRepositoryObjects } = await import("../dist/objects.js");
  const { createWatchAfterSetupPort, setupBaseOf, setupReach } = await import("../dist/gate/watch.js");
  const scratch = mkdtempSync(join(tmpdir(), "object-copy-entry-"));
  try {
    const root = join(scratch, "clone");
    git(scratch, "clone", "--quiet", "--shared", repo, root);
    if (setup !== undefined) git(root, "-c", "protocol.file.allow=always", "submodule", "--quiet", "update", "--init");
    const own = createGit(env, { fetches: true });
    const base = own.head(root);
    const runs = { without: [], with: [] };
    for (let at = 0; at < 9; at++) {
      // The first of the two finds colder caches, so each is first in turn.
      const kinds = Object.entries(runs);
      for (const [kind, times] of at % 2 === 0 ? kinds : kinds.reverse()) {
        const path = join(scratch, `${kind}-${at}`);
        const start = performance.now();
        let copy;
        if (kind === "with") {
          own.filesOf(root, base);
          copy = await copyRepositoryObjects(env, join(root, ".git"), [base], [], undefined, false);
        }
        try {
          if (setup !== undefined) {
            const manifest = own.showFile(root, base, "package.json", copy?.objects);
            setupReach(setup, manifest, setupBaseOf(own, root, base, copy?.objects));
          }
          own.addWorktree(root, path, `entry/${kind}-${at}`, base, undefined, copy?.objects);
        } finally {
          copy?.remove();
        }
        times.push((performance.now() - start) / 1000);
        git(root, "worktree", "remove", "--force", path);
      }
    }
    const files = own.filesOf(root, base).paths.size;
    const [without, copied] = Object.values(runs).map((times) => times.sort((a, b) => a - b)[4]);
    const cells = [basename(repo), files.toLocaleString("en"), without, copied, copied - without];
    const print = (row) =>
      console.log(`| ${row.map((cell) => (typeof cell === "number" ? `${cell.toFixed(2)} s` : cell)).join(" | ")} |`);
    print(cells);
    if (setup === undefined) return;
    const path = join(scratch, "after-setup");
    git(root, "worktree", "add", "--quiet", "--detach", path);
    git(path, "-c", "protocol.file.allow=always", "submodule", "--quiet", "update", "--init");
    const driver = createGit(env);
    const [tree, watch] = [driver.tree(path), { scripts: [], keys: [], files: [] }];
    const times = [];
    let reached;
    for (let at = 0; at < 9; at++) {
      // The driver has this copy already: it compares the tree the setup command left from it.
      const copy = await copyRepositoryObjects(env, join(root, ".git"), [base], [], undefined, false);
      try {
        const start = performance.now();
        reached = createWatchAfterSetupPort(driver)({ root: path, base, tree, setup, watch, objects: copy.objects });
        times.push((performance.now() - start) / 1000);
      } finally {
        // The copy is in a directory of its own, which the scratch directory's removal does not take.
        copy.remove();
      }
    }
    print([
      `${basename(repo)}, files reached: ${reached.files.length}`,
      files.toLocaleString("en"),
      times.sort((a, b) => a - b)[4],
    ]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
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
