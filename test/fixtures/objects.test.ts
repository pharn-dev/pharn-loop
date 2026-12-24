// The copy of a run's objects that git writes from their content (CORE-1344), on real repositories: an honest one, in
// every form git keeps its objects, names nothing, and an object stored under another object's id is named, never
// copied under that id.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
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
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test, vi } from "vitest";
import type { ObjectCopy } from "../../src/driver/ports.js";
import { gitProgram } from "../../src/git.js";
import { copyObjects, copyRepositoryObjects, ownGitEnv } from "../../src/objects.js";
import { createFixtureRepo, type FixtureRepo, isolatedGitEnv, largeIndexFiles } from "../support/fixture-repo.js";

/** Every process this file's code starts, as spawn() returned it, so a test can tell how a process it caused ended. */
vi.mock("node:child_process", async (importOriginal) => {
  const child = await importOriginal<typeof import("node:child_process")>();
  return { ...child, spawn: vi.fn(child.spawn) };
});

const FORGE_OBJECT = fileURLToPath(new URL("../support/forge-object.mjs", import.meta.url));
const FILES = { "README.md": "# objects\n", "src/a.js": "a\n", "src/b.js": "b\n" };

function fixture(files: Record<string, string> = FILES): FixtureRepo {
  const repo = createFixtureRepo(files);
  onTestFinished(repo.cleanup);
  return repo;
}

/** A copy of the objects of `commits`, each a name git resolves in `dir`, in `repo`, removed when the test ends. */
async function copied(repo: FixtureRepo, commits: string[], dir = repo.dir): Promise<ObjectCopy> {
  const ids = commits.map((commit) => git(repo, dir, "rev-parse", "--verify", commit));
  const copy = await copyRepositoryObjects(repo.env, gitDirOf(repo, dir), ids);
  onTestFinished(copy.remove);
  return copy;
}

function gitDirOf(repo: FixtureRepo, dir: string): string {
  return execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: dir,
    env: repo.env,
    encoding: "utf8",
  }).trim();
}

function git(repo: FixtureRepo, dir: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: dir, env: repo.env, encoding: "utf8" }).trim();
}

/** Stores `content` as the loose object `id` of `type` in the objects of the repository at `dir`. */
function forge(repo: FixtureRepo, id: string, content: string | Buffer, type = "blob", dir = repo.dir): void {
  execFileSync("node", [FORGE_OBJECT, join(gitDirOf(repo, dir), "objects"), id, type], { input: content });
}

/** What the copy holds under `id`, or null when it does not hold it. */
function inCopy(repo: FixtureRepo, copy: ObjectCopy, id: string): string | null {
  const env = { ...repo.env, GIT_DIR: join(copy.objects, ".."), GIT_OBJECT_DIRECTORY: copy.objects };
  try {
    return execFileSync("git", ["cat-file", "-p", id], { cwd: repo.dir, env, encoding: "utf8", stdio: "pipe" });
  } catch {
    return null;
  }
}

/** The packs in the objects of the repository at `dir`. */
function packs(repo: FixtureRepo, dir: string): string[] {
  const pack = join(gitDirOf(repo, dir), "objects", "pack");
  return existsSync(pack) ? readdirSync(pack).filter((name) => name.endsWith(".pack")) : [];
}

test("an honest repository names nothing, with its objects loose, packed, in a multi-pack index, or borrowed", async () => {
  const repo = fixture();
  repo.git("commit", "--quiet", "--allow-empty", "--message", "second");
  const head = git(repo, repo.dir, "rev-parse", "HEAD");
  const base = git(repo, repo.dir, "rev-parse", "HEAD~1");
  expect((await copied(repo, [base, head])).mismatched).toEqual([]);
  repo.git("gc", "--quiet");
  expect(packs(repo, repo.dir)).toHaveLength(1);
  expect((await copied(repo, [base, head])).mismatched).toEqual([]);
  repo.git("multi-pack-index", "write");
  const copy = await copied(repo, [base, head]);
  expect(copy.mismatched).toEqual([]);
  expect(inCopy(repo, copy, `${head}:src/a.js`)).toBe("a\n");
  // A clone that borrows the objects of another through its alternates.
  const shared = join(repo.dir, "..", "shared");
  execFileSync("git", ["clone", "--quiet", "--shared", repo.dir, shared], { env: repo.env });
  expect(readdirSync(join(shared, ".git", "objects")).filter((name) => /^[0-9a-f]{2}$/.test(name))).toEqual([]);
  expect((await copied(repo, [head], shared)).mismatched).toEqual([]);
});

test("names a blob of the commit's tree stored under another id, and the copy holds the true content", async () => {
  const repo = fixture();
  const id = git(repo, repo.dir, "rev-parse", "HEAD:src/a.js");
  forge(repo, id, "forged\n");
  expect(repo.git("cat-file", "blob", id)).toBe("forged\n");
  const copy = await copied(repo, ["HEAD"]);
  expect(copy.mismatched).toEqual([id]);
  expect(inCopy(repo, copy, id)).toBeNull();
  expect(inCopy(repo, copy, git(repo, repo.dir, "rev-parse", "HEAD:src/b.js"))).toBe("b\n");
});

test("names a blob of the base's tree stored under another id, which the turn's commit no longer holds", async () => {
  const repo = fixture();
  const base = git(repo, repo.dir, "rev-parse", "HEAD");
  const id = git(repo, repo.dir, "rev-parse", "HEAD:src/a.js");
  writeFileSync(join(repo.dir, "src/a.js"), "a, changed\n");
  repo.git("commit", "--quiet", "--all", "--message", "change a");
  forge(repo, id, "a, changed\n");
  expect((await copied(repo, ["HEAD"])).mismatched).toEqual([]);
  expect((await copied(repo, [base, "HEAD"])).mismatched).toEqual([id]);
});

test("a pack that holds other content under a loose object's id leaves the copy with the true content or naming it", async () => {
  const repo = fixture();
  const id = git(repo, repo.dir, "rev-parse", "HEAD:src/a.js");
  const other = execFileSync("git", ["hash-object", "-w", "--stdin"], {
    cwd: repo.dir,
    env: repo.env,
    input: "forged\n",
    encoding: "utf8",
  }).trim();
  const prefix = join(repo.dir, ".git", "objects", "pack", "pack");
  const name = execFileSync("git", ["pack-objects", "-q", prefix], {
    cwd: repo.dir,
    env: repo.env,
    input: `${other}\n`,
    encoding: "utf8",
  }).trim();
  rmSync(join(repo.dir, ".git", "objects", other.slice(0, 2), other.slice(2)));
  renameIdInIndex(`${prefix}-${name}.idx`, other, id);
  // Two copies of the id: the true loose one, and the pack's.
  expect(repo.git("cat-file", "-e", id)).toBe("");
  const copy = await copied(repo, ["HEAD"]);
  const held = inCopy(repo, copy, id);
  if (held === null) expect(copy.mismatched).toEqual([id]);
  else expect(held).toBe("a\n");
});

/**
 * Rewrites the index of a pack that holds one object so that it names `from` as `to`: its fan-out table, the id, and
 * its checksum. The pack itself is not changed.
 */
function renameIdInIndex(path: string, from: string, to: string): void {
  const index = readFileSync(path);
  const fanout = 8;
  const names = fanout + 256 * 4;
  expect(index.toString("hex", names, names + 20)).toBe(from);
  const first = Number.parseInt(to.slice(0, 2), 16);
  for (let byte = 0; byte < 256; byte++) index.writeUInt32BE(byte < first ? 0 : 1, fanout + byte * 4);
  Buffer.from(to, "hex").copy(index, names);
  createHash("sha1")
    .update(index.subarray(0, index.length - 20))
    .digest()
    .copy(index, index.length - 20);
  chmodSync(path, 0o644);
  writeFileSync(path, index);
}

test("names a tree and a commit stored under another's id", async () => {
  const repo = fixture();
  const head = git(repo, repo.dir, "rev-parse", "HEAD");
  const tree = git(repo, repo.dir, "rev-parse", "HEAD:src");
  const raw = execFileSync("git", ["cat-file", "tree", tree], { cwd: repo.dir, env: repo.env });
  // The same entries with a's and b's ids swapped.
  const a = git(repo, repo.dir, "rev-parse", "HEAD:src/a.js");
  const b = git(repo, repo.dir, "rev-parse", "HEAD:src/b.js");
  const swapped = Buffer.from(
    raw.toString("hex").replace(a, "x".repeat(40)).replace(b, a).replace("x".repeat(40), b),
    "hex",
  );
  forge(repo, tree, swapped, "tree");
  expect((await copied(repo, [head])).mismatched).toEqual([tree]);
  const commit = execFileSync("git", ["cat-file", "commit", head], { cwd: repo.dir, env: repo.env, encoding: "utf8" });
  forge(repo, head, `${commit}more\n`, "commit");
  // git 2.36 hashes a commit it is given as it parses it, and fails: the copy is not made.
  const named = await copied(repo, [head]).then(
    (copy) => copy.mismatched,
    (error: Error) => error.message,
  );
  if (typeof named === "string") expect(named).toContain(`hash mismatch ${head}`);
  else expect(named).toContain(head);
});

test("hashes the objects of a SHA-256 repository with SHA-256", async () => {
  const repo = fixture();
  const dir = join(repo.dir, "..", "sha256");
  mkdirSync(dir);
  git(repo, dir, "init", "--quiet", "--object-format=sha256");
  writeFileSync(join(dir, "a.js"), "a\n");
  git(repo, dir, "add", "a.js");
  git(repo, dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "--message", "one");
  expect((await copied(repo, ["HEAD"], dir)).mismatched).toEqual([]);
  const id = git(repo, dir, "rev-parse", "HEAD:a.js");
  expect(id).toHaveLength(64);
  forge(repo, id, "forged\n", "blob", dir);
  expect((await copied(repo, ["HEAD"], dir)).mismatched).toEqual([id]);
});

/** A sparse partial clone of a repository whose deep/a.js and deep/b.js it lacks, and the fixture that holds both. */
function sparsePartialClone(): { origin: FixtureRepo; clone: string } {
  const origin = fixture({ "README.md": "# objects\n", "deep/a.js": "a\n", "deep/b.js": "b\n" });
  origin.git("config", "uploadpack.allowFilter", "true");
  const clone = join(origin.dir, "..", "partial");
  const url = `file://${origin.dir}`;
  execFileSync("git", ["clone", "--quiet", "--filter=blob:none", "--sparse", url, clone], { env: origin.env });
  return { origin, clone };
}

test("names the objects a sparse partial clone lacks as missing, and fetches nothing", async () => {
  const { origin, clone } = sparsePartialClone();
  const before = packs(origin, clone);
  expect(git(origin, clone, "rev-list", "--objects", "--missing=print", "HEAD")).toContain("?");
  const copy = await copied(origin, ["HEAD"], clone);
  expect(copy.mismatched).toEqual([]);
  const lacked = [git(origin, clone, "rev-parse", "HEAD:deep/a.js"), git(origin, clone, "rev-parse", "HEAD:deep/b.js")];
  expect([...copy.missing].sort()).toEqual(lacked.sort());
  expect(packs(origin, clone)).toEqual(before);
  expect(inCopy(origin, copy, git(origin, clone, "rev-parse", "HEAD:README.md"))).toBe("# objects\n");
});

test("once every file is checked out, as `run` does, a sparse partial clone names nothing and the copy fetches nothing", async () => {
  const { origin, clone } = sparsePartialClone();
  git(origin, clone, "sparse-checkout", "disable");
  const before = packs(origin, clone);
  const copy = await copied(origin, ["HEAD"], clone);
  expect(copy).toMatchObject({ mismatched: [], missing: [] });
  expect(packs(origin, clone)).toEqual(before);
  expect(inCopy(origin, copy, git(origin, clone, "rev-parse", "HEAD:deep/a.js"))).toBe("a\n");
});

test("names an object the repository does not hold as missing, and runs no upload-pack its configuration names", async () => {
  const repo = fixture();
  const marker = join(repo.stateHome, "fetched");
  mkdirSync(repo.stateHome, { recursive: true });
  repo.git("config", "remote.x.url", repo.dir);
  repo.git("config", "remote.x.promisor", "true");
  repo.git("config", "remote.x.uploadpack", `touch '${marker}'; false`);
  const id = git(repo, repo.dir, "rev-parse", "HEAD:src/a.js");
  rmSync(join(repo.dir, ".git", "objects", id.slice(0, 2), id.slice(2)));
  const copy = await copied(repo, ["HEAD"]);
  expect(copy).toMatchObject({ mismatched: [], missing: [id] });
  expect(existsSync(marker)).toBe(false);
  expect(inCopy(repo, copy, id)).toBeNull();
});

test("reads the repository's objects with none of its configuration: an `include.path` that names a FIFO does not hold it", async () => {
  const repo = fixture();
  const head = git(repo, repo.dir, "rev-parse", "HEAD");
  mkdirSync(repo.stateHome, { recursive: true });
  const fifo = join(repo.stateHome, "fifo");
  const opened = join(repo.stateHome, "opened");
  execFileSync("mkfifo", [fifo]);
  // A git that read the configuration would wait to open the FIFO until something opens it to write: this does, and
  // says so, so the test never hangs, and shows whether git opened it.
  const writer = spawn("sh", ["-c", `exec 3>'${fifo}'; : > '${opened}'`], { stdio: "ignore" });
  onTestFinished(() => {
    writer.kill();
  });
  appendFileSync(join(repo.dir, ".git", "config"), `[include]\n\tpath = ${fifo}\n`);
  const copy = await copyRepositoryObjects(repo.env, join(repo.dir, ".git"), [head]);
  onTestFinished(copy.remove);
  expect(copy).toMatchObject({ mismatched: [], missing: [] });
  expect(existsSync(opened)).toBe(false);
});

test("in a shallow clone cut at HEAD, names nothing", async () => {
  const origin = fixture();
  origin.git("commit", "--quiet", "--allow-empty", "--message", "second");
  const clone = join(origin.dir, "..", "shallow");
  execFileSync("git", ["clone", "--quiet", "--depth", "1", `file://${origin.dir}`, clone], { env: origin.env });
  expect(existsSync(join(clone, ".git", "shallow"))).toBe(true);
  expect((await copied(origin, ["HEAD"], clone)).mismatched).toEqual([]);
});

test("does not copy the commit a gitlink names, which is in the submodule's repository", async () => {
  const repo = fixture();
  const elsewhere = "1".repeat(40);
  repo.git("update-index", "--add", "--cacheinfo", `160000,${elsewhere},lib`);
  repo.git("commit", "--quiet", "--message", "a gitlink");
  expect((await copied(repo, ["HEAD"])).mismatched).toEqual([]);
});

test("copies a tree too large for one pipe's buffer", async () => {
  const repo = fixture(largeIndexFiles());
  const copy = await copied(repo, ["HEAD"]);
  expect(copy.mismatched).toEqual([]);
  expect(inCopy(repo, copy, git(repo, repo.dir, "rev-parse", "HEAD^{tree}"))).not.toBeNull();
});

test("copies a tree it is given, with every tree and blob in it", async () => {
  const repo = fixture();
  const tree = git(repo, repo.dir, "rev-parse", "HEAD^{tree}");
  const blob = git(repo, repo.dir, "rev-parse", "HEAD:src/a.js");
  writeFileSync(join(repo.dir, "src/a.js"), "a, changed\n");
  repo.git("commit", "--quiet", "--all", "--message", "change a");
  const head = git(repo, repo.dir, "rev-parse", "HEAD");
  // HEAD no longer holds the blob: only the tree names it.
  const copy = await copyRepositoryObjects(repo.env, join(repo.dir, ".git"), [head], [tree]);
  onTestFinished(copy.remove);
  expect(copy.mismatched).toEqual([]);
  expect(inCopy(repo, copy, tree)).not.toBeNull();
  expect(inCopy(repo, copy, git(repo, repo.dir, "rev-parse", `${tree}:src`))).not.toBeNull();
  expect(inCopy(repo, copy, blob)).toBe("a\n");
  // A blob only the tree names, stored under another id, is named.
  forge(repo, blob, "forged\n");
  expect((await copied(repo, ["HEAD"])).mismatched).toEqual([]);
  const forged = await copyRepositoryObjects(repo.env, join(repo.dir, ".git"), [head], [tree]);
  onTestFinished(forged.remove);
  expect(forged.mismatched).toEqual([blob]);
  // And one the repository does not hold is an error.
  await expect(copyRepositoryObjects(repo.env, join(repo.dir, ".git"), [head], ["3".repeat(40)])).rejects.toThrow(
    /^git rev-list: .*3{40}/,
  );
});

test("without the files' contents, copies the commits and the trees alone, and names a tree stored under another's id", async () => {
  const repo = fixture();
  const [head, tree, src, blob] = ["HEAD", "HEAD^{tree}", "HEAD:src", "HEAD:src/a.js"].map((name) =>
    git(repo, repo.dir, "rev-parse", name),
  ) as [string, string, string, string];
  const trees = async () => {
    const copy = await copyRepositoryObjects(repo.env, join(repo.dir, ".git"), [head], [tree], undefined, false);
    onTestFinished(copy.remove);
    return copy;
  };
  // A blob the repository lacks, or holds with other content, is not the copy's to name.
  forge(repo, blob, "forged\n");
  const copy = await trees();
  expect(copy).toMatchObject({ mismatched: [], missing: [] });
  expect(inCopy(repo, copy, src)).not.toBeNull();
  expect(inCopy(repo, copy, blob)).toBeNull();
  forge(repo, src, Buffer.alloc(0), "tree");
  expect((await trees()).mismatched).toEqual([src]);
});

test("throws with git's message for a commit the repository does not hold, and leaves nothing behind", async () => {
  const repo = fixture();
  const temp = join(repo.stateHome, "temp");
  mkdirSync(temp, { recursive: true });
  vi.stubEnv("TMPDIR", temp);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const made = await copyRepositoryObjects(repo.env, join(repo.dir, ".git"), [
    git(repo, repo.dir, "rev-parse", "HEAD"),
  ]);
  // The directory is made there: the fixture holds.
  expect(readdirSync(temp).filter((name) => name.startsWith("pharn-loop-objects-"))).toHaveLength(1);
  made.remove();
  await expect(copyRepositoryObjects(repo.env, join(repo.dir, ".git"), ["2".repeat(40)])).rejects.toThrow(
    /^git rev-list: .*2{40}/,
  );
  expect(readdirSync(temp)).toEqual([]);
});

/** `promise`, or a rejection once 10 s have passed without it settling. */
function within10s<T>(promise: Promise<T>): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      setTimeout(() => reject(new Error("still copying after 10 s")), 10_000).unref();
    }),
  ]);
}

test("returns with index-pack's error when index-pack ends before the pack does", async () => {
  const repo = fixture();
  // Larger than the pipes between the two gits hold, so pack-objects is still writing when index-pack ends.
  writeFileSync(join(repo.dir, "big.bin"), randomBytes(2 * 1024 * 1024));
  repo.git("add", "--all");
  repo.git("commit", "--quiet", "--message", "big");
  const head = git(repo, repo.dir, "rev-parse", "HEAD");
  const to = mkdtempSync(join(tmpdir(), "pharn-loop-objects-test-"));
  onTestFinished(() => rmSync(to, { recursive: true, force: true }));
  const own = ownGitEnv(isolatedGitEnv());
  execFileSync("git", ["init", "--quiet", "--bare", to], { env: own });
  // index-pack cannot write its pack there, and ends before it reads the pack.
  rmSync(join(to, "objects", "pack"), { recursive: true, force: true });
  writeFileSync(join(to, "objects", "pack"), "");
  const copying = copyObjects({
    from: { cwd: repo.dir, env: repo.env },
    to: { cwd: to, env: { ...own, GIT_DIR: to } },
    commits: [head],
  });
  await expect(within10s(copying)).rejects.toThrow(/^git index-pack: /);
});

test("when index-pack does not start, ends pack-objects before it returns", async () => {
  const repo = fixture();
  const head = git(repo, repo.dir, "rev-parse", "HEAD");
  const bin = join(repo.stateHome, "bin");
  const none = join(repo.stateHome, "none");
  mkdirSync(bin, { recursive: true });
  mkdirSync(none, { recursive: true });
  // A pack-objects that never ends, and git itself for every other command.
  const real = gitProgram(repo.env);
  writeFileSync(join(bin, "git"), `#!/bin/sh\n[ "$1" = pack-objects ] && exec sleep 30\nexec '${real}' "$@"\n`, {
    mode: 0o755,
  });
  const to = mkdtempSync(join(tmpdir(), "pharn-loop-objects-test-"));
  onTestFinished(() => rmSync(to, { recursive: true, force: true }));
  const own = ownGitEnv(isolatedGitEnv());
  execFileSync("git", ["init", "--quiet", "--bare", to], { env: own });
  const started = vi.mocked(spawn).mock.results.length;
  // No git on index-pack's PATH: it fails to start, as it would for want of a file descriptor.
  const copying = copyObjects({
    from: { cwd: repo.dir, env: { ...repo.env, PATH: `${bin}:/usr/bin:/bin` } },
    to: { cwd: to, env: { ...own, GIT_DIR: to, PATH: none } },
    commits: [head],
  });
  await expect(within10s(copying)).rejects.toThrow(/^git index-pack: spawn git ENOENT$/);
  // The pack-objects this copy started, and no process of another test: it was killed and has ended. One left running
  // would have neither an exit code nor a signal for 30 s.
  const packers = vi
    .mocked(spawn)
    .mock.results.slice(started)
    .map((result) => result.value as ChildProcess)
    .filter((child) => child.spawnargs[1] === "pack-objects");
  expect(packers).toHaveLength(1);
  expect({ code: packers[0]?.exitCode, signal: packers[0]?.signalCode }).toEqual({ code: null, signal: "SIGKILL" });
});

test("gives up at its limit on an object git cannot finish reading", async () => {
  const repo = fixture();
  const head = git(repo, repo.dir, "rev-parse", "HEAD");
  const id = git(repo, repo.dir, "rev-parse", "HEAD:src/a.js");
  const file = join(repo.dir, ".git", "objects", id.slice(0, 2), id.slice(2));
  // git finds the object there, and waits to open it until something opens it to write, which nothing does.
  rmSync(file, { force: true });
  execFileSync("mkfifo", [file]);
  const copying = copyRepositoryObjects(repo.env, join(repo.dir, ".git"), [head], [], 2000);
  await expect(within10s(copying)).rejects.toThrow(/^git \S+ was killed at the copy's limit of 2s$/);
});

test("gives up at its limit before git has listed the objects", async () => {
  const repo = fixture();
  const head = git(repo, repo.dir, "rev-parse", "HEAD");
  await expect(copyRepositoryObjects(repo.env, join(repo.dir, ".git"), [head], [], 1)).rejects.toThrow(
    /^git rev-list was killed at the copy's limit of 0\.001s$/,
  );
});

test("remove() removes the copy", async () => {
  const repo = fixture();
  const copy = await copyRepositoryObjects(repo.env, join(repo.dir, ".git"), [
    git(repo, repo.dir, "rev-parse", "HEAD"),
  ]);
  expect(existsSync(copy.objects)).toBe(true);
  copy.remove();
  expect(existsSync(join(copy.objects, ".."))).toBe(false);
  copy.remove();
});

test("with a history, copies the commits of the range without their trees, and names its boundary", async () => {
  const repo = fixture();
  const base = git(repo, repo.dir, "rev-parse", "HEAD");
  writeFileSync(join(repo.dir, "src/a.js"), "a, in the middle\n");
  repo.git("commit", "--quiet", "--all", "--message", "middle");
  const middle = git(repo, repo.dir, "rev-parse", "HEAD");
  writeFileSync(join(repo.dir, "src/a.js"), "a, at the head\n");
  repo.git("commit", "--quiet", "--all", "--message", "head");
  const to = mkdtempSync(join(tmpdir(), "pharn-loop-objects-test-"));
  onTestFinished(() => rmSync(to, { recursive: true, force: true }));
  const own = ownGitEnv(isolatedGitEnv());
  execFileSync("git", ["init", "--quiet", "--bare", to], { env: own });
  const from = { cwd: repo.dir, env: repo.env };
  const copy = await copyObjects({
    from,
    to: { cwd: to, env: { ...own, GIT_DIR: to } },
    commits: [base, "HEAD"],
    history: { base, head: "HEAD" },
  });
  expect(copy).toEqual({ mismatched: [], missing: [], boundary: [base] });
  const held = (id: string): boolean => {
    try {
      execFileSync("git", ["cat-file", "-e", id], { env: { ...own, GIT_DIR: to }, stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  };
  expect(held(middle)).toBe(true);
  expect(held(git(repo, repo.dir, "rev-parse", `${middle}:src/a.js`))).toBe(false);
});
