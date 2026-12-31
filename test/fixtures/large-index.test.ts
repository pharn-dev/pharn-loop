// CORE-1239: git's listings of a large index, of a tree and of a checkout's status are read whole, whatever their
// size. Node holds the output of a synchronous call in a buffer of 1 MiB unless told otherwise, and about 8,000 tracked
// files with ordinary paths fill it. Each repository test asserts that its listings are longer than that, so a smaller
// fixture fails instead of testing nothing, and checks an entry that sorts at the end of the index.
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { createGit, readRecords } from "../../src/git.js";
import { createFixtureRepo, type FixtureRepo, gitOutputBytes, largeIndexFiles } from "../support/fixture-repo.js";

const MIB = 1024 * 1024;
const RUN = "20261217T103500123Z-c0e239";
const BRANCH = "pharn-loop/large-index-c0e239";

/** `files` in a fixture repository whose index listings are both longer than 1 MiB, checked. */
function largeRepo(files: Readonly<Record<string, string>> = {}): FixtureRepo {
  const repo = createFixtureRepo({ ...largeIndexFiles(), ...files });
  onTestFinished(repo.cleanup);
  expect(gitOutputBytes(repo, "ls-files", "-v", "-z")).toBeGreaterThan(MIB);
  expect(gitOutputBytes(repo, "ls-files", "--stage", "-z")).toBeGreaterThan(MIB);
  return repo;
}

describe("an index whose listings are longer than 1 MiB", () => {
  test("files marked assume-unchanged, skip-worktree or both at the end of the index are staged and committed", async () => {
    const repo = largeRepo({ "zz/assumed.txt": "a\n", "zz/both.txt": "b\n", "zz/skipped.txt": "s\n" });
    const git = createGit(repo.env);
    const path = join(repo.stateHome, "worktrees", RUN);
    git.addWorktree(repo.dir, path, BRANCH, git.head(repo.dir));
    // git applies one mark option per call: one call with both would set only assume-unchanged.
    repo.git("-C", path, "update-index", "--assume-unchanged", "zz/assumed.txt");
    repo.git("-C", path, "update-index", "--skip-worktree", "zz/skipped.txt");
    repo.git("-C", path, "update-index", "--assume-unchanged", "zz/both.txt");
    repo.git("-C", path, "update-index", "--skip-worktree", "zz/both.txt");
    // A lowercase `s`: assume-unchanged and skip-worktree at once, so both marks must be cleared.
    expect(repo.git("-C", path, "ls-files", "-v", "zz/both.txt")).toBe("s zz/both.txt\n");
    writeFileSync(join(path, "zz/assumed.txt"), "a edited\n");
    writeFileSync(join(path, "zz/both.txt"), "b edited\n");
    writeFileSync(join(path, "zz/skipped.txt"), "s edited\n");

    const before = git.tree(path);
    await git.commitAll(path, "pharn-loop: iteration 1 (build)");

    expect(repo.git("show", `${BRANCH}:zz/assumed.txt`)).toBe("a edited\n");
    expect(repo.git("show", `${BRANCH}:zz/both.txt`)).toBe("b edited\n");
    expect(repo.git("show", `${BRANCH}:zz/skipped.txt`)).toBe("s edited\n");
    expect(before).toBe(repo.git("rev-parse", `${BRANCH}^{tree}`).trim());
    expect(git.isClean(path)).toBe(true);
  });

  test("a submodule at the end of the index is read: an edit inside it changes the tree, and gitlinks lists it", () => {
    const sub = createFixtureRepo({ "inside.txt": "x\n" });
    onTestFinished(sub.cleanup);
    const repo = largeRepo();
    repo.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", sub.dir, "zz/sub");
    repo.git("commit", "--quiet", "-m", "submodule");
    const git = createGit(repo.env);

    const id = git.tree(repo.dir);
    expect(id).toMatch(/^[0-9a-f]+\+[0-9a-f]+$/);
    writeFileSync(join(repo.dir, "zz/sub/inside.txt"), "edited\n");
    expect(git.tree(repo.dir)).not.toBe(id);
    expect(git.gitlinks(repo.dir, "HEAD")).toEqual([{ path: "zz/sub", commit: sub.git("rev-parse", "HEAD").trim() }]);
  });

  test("in a sparse checkout, a file outside the definition at the index's end is staged, an absent one kept", () => {
    const repo = largeRepo({ "zz/outside.txt": "o\n", "zz/absent.txt": "x\n" });
    repo.git("sparse-checkout", "set", "--no-cone", "/samples/");
    expect(existsSync(join(repo.dir, "zz/outside.txt"))).toBe(false);
    const git = createGit(repo.env);
    expect(git.tree(repo.dir)).toBe(repo.git("rev-parse", "HEAD^{tree}").trim());

    mkdirSync(join(repo.dir, "zz"), { recursive: true });
    writeFileSync(join(repo.dir, "zz/outside.txt"), "changed\n");
    const id = git.tree(repo.dir);

    expect(repo.git("show", `${id}:zz/outside.txt`)).toBe("changed\n");
    expect(repo.git("show", `${id}:zz/absent.txt`)).toBe("x\n");
  });

  test("isClean reads a status longer than 1 MiB", () => {
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    for (const path of Object.keys(largeIndexFiles())) {
      mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
      writeFileSync(join(repo.dir, path), "");
    }
    expect(gitOutputBytes(repo, "status", "--porcelain", "-z", "--untracked-files=all")).toBeGreaterThan(MIB);

    expect(createGit(repo.env).isClean(repo.dir)).toBe(false);
  });

  test("the files not in the index are listed before a turn though they take more than git's output may be in memory", async () => {
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    const bin = join(repo.stateHome, "bin");
    mkdirSync(bin, { recursive: true });
    // Stands in for git where it lists them: 700,000 paths of 99 bytes.
    const lists = `case "$*" in *--others*) exec perl -e 'printf "%099d\\0", $_ for 1 .. 700000';; esac`;
    writeFileSync(join(bin, "git"), `#!/bin/sh\n${lists}\nPATH="\${PATH#*:}"\nexec git "$@"\n`, { mode: 0o755 });
    const git = createGit({ ...repo.env, PATH: `${bin}:${repo.env.PATH}` });
    expect((await git.unlisted(repo.dir)).size).toBe(700_000);
  });

  test("a listing git fails to give throws with what git said, and so does a git that does not start", () => {
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    expect(() => createGit(repo.env).gitlinks(repo.dir, "no-such-tree")).toThrow(/fatal:/);
    // The code is for what tells one error of the system from another, the cause for a stop (CORE-1659).
    expect(() => createGit({ ...repo.env, PATH: "/nonexistent" }).isClean(repo.dir)).toThrow(
      expect.objectContaining({
        message: "spawnSync git ENOENT",
        code: "ENOENT",
        cause: "spawnSync git ENOENT",
      }),
    );
  });
});

describe("readRecords", () => {
  test("gives the same records at every block size, records and characters split across blocks included", () => {
    // A Latin-1 name is a path that is not UTF-8: its bytes are given as they are, never decoded.
    const latin1 = Buffer.from("h café.txt", "latin1");
    const records = [
      Buffer.from("H a.txt"),
      Buffer.from("h ż/ę.txt"),
      Buffer.of(),
      latin1,
      Buffer.from("S 日本語/ファイル"),
    ];
    records.push(Buffer.from("last without NUL"));
    const bytes = Buffer.concat(
      records.flatMap((record, index) => (index < records.length - 1 ? [record, Buffer.of(0)] : [record])),
    );
    const dir = mkdtempSync(join(tmpdir(), "pharn-loop-records-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const fd = openSync(join(dir, "out"), "w+");
    onTestFinished(() => closeSync(fd));
    writeSync(fd, bytes);

    for (let block = 1; block <= bytes.length + 1; block++) {
      // Every record is kept until the end: one that shared the bytes read into next would have changed by then.
      const read: Buffer[] = [];
      readRecords(fd, (record) => read.push(record), block);
      expect(read, `block of ${block} bytes`).toEqual(records);
    }
  });

  test("gives nothing for an empty file", () => {
    const dir = mkdtempSync(join(tmpdir(), "pharn-loop-records-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const fd = openSync(join(dir, "out"), "w+");
    onTestFinished(() => closeSync(fd));
    const read: Buffer[] = [];
    readRecords(fd, (record) => read.push(record));
    expect(read).toEqual([]);
  });
});
