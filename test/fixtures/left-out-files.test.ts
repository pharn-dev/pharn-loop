// `leftOut` against real repositories (CORE-1342): the files the index marks skip-worktree that the work tree does not
// hold, which a later round's setup command may leave off the disk again, and a test could write, load and remove unseen.
import { execFileSync } from "node:child_process";
import { rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { createGit } from "../../src/git.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";

const FILES = { "README.md": "# app\n", "src/a.js": "a\n", "docs/b.md": "b\n" };

function withRepo(files: Record<string, string> = FILES) {
  const repo = createFixtureRepo(files);
  onTestFinished(repo.cleanup);
  return { repo, git: createGit(repo.env) };
}

/** Runs git in `cwd` with `input` on its standard input, both as bytes. */
function gitBytes(repo: FixtureRepo, cwd: string, args: string[], input?: Buffer): Buffer {
  return execFileSync("git", args, { cwd, env: repo.env, input, stdio: ["pipe", "pipe", "pipe"] });
}

test("names a file marked skip-worktree that is not on disk, and none once it is back", () => {
  const { repo, git } = withRepo();
  repo.git("update-index", "--skip-worktree", "src/a.js");
  rmSync(join(repo.dir, "src/a.js"));
  expect(git.leftOut(repo.dir)).toEqual(["src/a.js"]);
  writeFileSync(join(repo.dir, "src/a.js"), "a\n");
  expect(git.leftOut(repo.dir)).toEqual([]);
});

test("names each file a sparse checkout leaves out, and none after the sparse checkout is turned off", () => {
  const { repo, git } = withRepo();
  repo.git("sparse-checkout", "set", "--no-cone", "/*", "!/docs/", "!/README.md");
  expect(git.leftOut(repo.dir)).toEqual(["README.md", "docs/b.md"]);
  repo.git("sparse-checkout", "disable");
  expect(git.leftOut(repo.dir)).toEqual([]);
});

test("names a file marked both skip-worktree and assume-unchanged that is not on disk", () => {
  const { repo, git } = withRepo();
  // git applies one of these marks per call.
  repo.git("update-index", "--skip-worktree", "src/a.js");
  repo.git("update-index", "--assume-unchanged", "src/a.js");
  rmSync(join(repo.dir, "src/a.js"));
  expect(repo.git("ls-files", "-v", "src/a.js")).toBe("s src/a.js\n");
  expect(git.leftOut(repo.dir)).toEqual(["src/a.js"]);
});

test("does not name a skip-worktree file on disk, a removed file that is not marked, or a gitlink marked skip-worktree", () => {
  const { repo, git } = withRepo();
  repo.git("update-index", "--skip-worktree", "README.md");
  rmSync(join(repo.dir, "src/a.js"));
  // A submodule added in the index only, with no directory, marked skip-worktree: `notCheckedOut` reads those.
  const head = repo.git("rev-parse", "HEAD").trim();
  repo.git("update-index", "--add", "--cacheinfo", `160000,${head},lib`);
  repo.git("update-index", "--skip-worktree", "lib");
  expect(git.leftOut(repo.dir)).toEqual([]);
});

test("does not name a committed symbolic link marked skip-worktree whose target is missing: the link is on disk", () => {
  const { repo, git } = withRepo();
  symlinkSync("missing.js", join(repo.dir, "src/link.js"));
  repo.git("add", "src/link.js");
  repo.git("commit", "--quiet", "-m", "link");
  repo.git("update-index", "--skip-worktree", "src/link.js");
  expect(git.leftOut(repo.dir)).toEqual([]);
  rmSync(join(repo.dir, "src/link.js"));
  expect(git.leftOut(repo.dir)).toEqual(["src/link.js"]);
});

test("names a path that is not UTF-8 by its bytes", () => {
  const { repo, git } = withRepo();
  const blob = repo.git("hash-object", "-w", "--stdin", "--path", "x").trim();
  const name = Buffer.from("src/café.js", "latin1");
  gitBytes(
    repo,
    repo.dir,
    ["update-index", "--add", "--index-info"],
    Buffer.concat([Buffer.from(`100644 ${blob}\t`), name, Buffer.from("\n")]),
  );
  gitBytes(repo, repo.dir, ["update-index", "-z", "--skip-worktree", "--stdin"], Buffer.concat([name, Buffer.of(0)]));
  // The byte 0xE9 is the lone surrogate U+DCE9 (pathText).
  expect(git.leftOut(repo.dir)).toEqual(["src/caf\udce9.js"]);
});

test("throws when git cannot read the index", () => {
  const { repo, git } = withRepo();
  writeFileSync(join(repo.dir, ".git", "index"), "not an index\n");
  expect(() => git.leftOut(repo.dir)).toThrow(/ls-files/);
});
