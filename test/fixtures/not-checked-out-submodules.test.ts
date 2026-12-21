// `notCheckedOut` against real repositories (CORE-1277): the submodules a turn's commit records that no gate command can
// run on, at any depth. What their directory holds is the other fact, `unrecordedSubmodules`.
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { createGit } from "../../src/git.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";

/** Lets `git submodule` clone from a path, which git refuses by default. */
const FILE_PROTOCOL = ["-c", "protocol.file.allow=always"];

/** A commit no repository holds. */
const NOWHERE = "1".repeat(40);

/** Runs git in `dir` with an identity of its own: the clone `submodule update` makes does not have the fixture's. */
function gitIn(repo: FixtureRepo, dir: string, ...args: string[]): string {
  const identity = ["-c", "user.name=pharn-loop fixture", "-c", "user.email=fixture@example.invalid"];
  return execFileSync("git", [...identity, ...args], { cwd: dir, env: repo.env, encoding: "utf8", stdio: "pipe" });
}

/**
 * A worktree of a repository whose submodule `lib` records its own submodule `vendor`: neither is checked out there.
 * `commitAll` commits what the worktree holds, as a turn does, and gives the commit.
 */
function withNestedLib() {
  const vendor = createFixtureRepo({ "v.js": "vendor\n" });
  onTestFinished(vendor.cleanup);
  const lib = createFixtureRepo({ file: "library\n" });
  onTestFinished(lib.cleanup);
  lib.git(...FILE_PROTOCOL, "submodule", "add", "--quiet", vendor.dir, "vendor");
  lib.git("commit", "--quiet", "--message", "add the submodule vendor");
  const repo = createFixtureRepo({ "README.md": "# app\n" });
  onTestFinished(repo.cleanup);
  repo.git(...FILE_PROTOCOL, "submodule", "add", "--quiet", lib.dir, "lib");
  repo.git("commit", "--quiet", "--message", "add the submodule lib");
  const root = join(dirname(repo.dir), "bare");
  repo.git("worktree", "add", "--quiet", "--detach", root, "HEAD");
  return {
    repo,
    root,
    git: createGit(repo.env),
    libCommit: lib.git("rev-parse", "HEAD").trim(),
    vendorCommit: vendor.git("rev-parse", "HEAD").trim(),
    libDir: lib.dir,
    inRoot: (...args: string[]): string => gitIn(repo, root, ...args),
    inLib: (...args: string[]): string => gitIn(repo, join(root, "lib"), ...args),
    commitAll: (): string => {
      gitIn(repo, root, "commit", "--quiet", "--all", "--allow-empty", "--message", "a turn");
      return gitIn(repo, root, "rev-parse", "HEAD").trim();
    },
  };
}

describe("a submodule that is not checked out", () => {
  test("is named with its recorded commit, whether its directory is empty, absent or holds a file", () => {
    const { git, root, libCommit } = withNestedLib();
    const named = { lib: libCommit };
    expect(git.notCheckedOut(root, "HEAD", {})).toEqual(named);
    rmSync(join(root, "lib"), { recursive: true });
    expect(git.notCheckedOut(root, "HEAD", {})).toEqual(named);
    mkdirSync(join(root, "lib"));
    writeFileSync(join(root, "lib", "cache"), "left by setup\n");
    expect(git.notCheckedOut(root, "HEAD", {})).toEqual(named);
  });

  test("is named at the commit it moved to, also one no repository holds", () => {
    const { git, root, inRoot, commitAll } = withNestedLib();
    inRoot("update-index", "--cacheinfo", `160000,${NOWHERE},lib`);
    expect(git.notCheckedOut(root, commitAll(), {})).toEqual({ lib: NOWHERE });
  });

  test("is not named once it is checked out, and is again after git submodule deinit", () => {
    const { git, root, libCommit, inRoot } = withNestedLib();
    inRoot(...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet", "--recursive");
    expect(git.notCheckedOut(root, "HEAD", {})).toEqual({});
    inRoot("submodule", "--quiet", "deinit", "--force", "lib");
    expect(git.notCheckedOut(root, "HEAD", {})).toEqual({ lib: libCommit });
  });
});

describe("a checked-out submodule whose repository sets a sparse checkout", () => {
  test("is named with its recorded commit, and is not once the sparse checkout is turned off", () => {
    const { git, root, libCommit, inRoot, inLib } = withNestedLib();
    inRoot(...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet", "--recursive");
    inLib("sparse-checkout", "set", "--no-cone", "/*", "!/file");
    expect(git.notCheckedOut(root, "HEAD", {})).toEqual({ lib: libCommit });
    inLib("sparse-checkout", "disable");
    expect(git.notCheckedOut(root, "HEAD", {})).toEqual({});
  });

  test("is named when the sparse checkout is set in its configuration alone", () => {
    const { git, root, libCommit, inRoot, inLib } = withNestedLib();
    inRoot(...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet", "--recursive");
    inLib("config", "core.sparseCheckout", "true");
    expect(git.notCheckedOut(root, "HEAD", {})).toEqual({ lib: libCommit });
  });

  test("is named when its core.sparseCheckout is not a boolean: git cannot be started there", () => {
    const { git, root, libCommit, inRoot, inLib } = withNestedLib();
    inRoot(...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet", "--recursive");
    inLib("config", "core.sparseCheckout", "maybe");
    expect(git.notCheckedOut(root, "HEAD", {})).toEqual({ lib: libCommit });
  });

  test("a file marked skip-worktree and removed in one that sets none does not name it: the setup command writes it", () => {
    const { git, root, inRoot, inLib } = withNestedLib();
    inRoot(...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet", "--recursive");
    inLib("update-index", "--skip-worktree", "file");
    rmSync(join(root, "lib", "file"));
    expect(git.notCheckedOut(root, "HEAD", {})).toEqual({});
  });
});

describe("after a later setup command (leftOut)", () => {
  test("a checked-out submodule whose index leaves a file off the disk is named with its recorded commit", () => {
    const { git, root, libCommit, inRoot, inLib } = withNestedLib();
    inRoot(...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet", "--recursive");
    inLib("update-index", "--skip-worktree", "file");
    rmSync(join(root, "lib", "file"));
    expect(git.notCheckedOut(root, "HEAD", {}, true)).toEqual({ lib: libCommit });
    expect(git.notCheckedOut(root, "HEAD", {})).toEqual({});
  });

  test("one whose file marked skip-worktree is on disk is not named", () => {
    const { git, root, inRoot, inLib } = withNestedLib();
    inRoot(...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet", "--recursive");
    inLib("update-index", "--skip-worktree", "file");
    expect(git.notCheckedOut(root, "HEAD", {}, true)).toEqual({});
  });

  test("a nested submodule whose index leaves a file off the disk is named by its path", () => {
    const { git, repo, root, vendorCommit, inRoot } = withNestedLib();
    inRoot(...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet", "--recursive");
    gitIn(repo, join(root, "lib", "vendor"), "update-index", "--skip-worktree", "v.js");
    rmSync(join(root, "lib", "vendor", "v.js"));
    expect(git.notCheckedOut(root, "HEAD", {}, true)).toEqual({ "lib/vendor": vendorCommit });
  });

  test("one that sets a sparse checkout is named once, and the submodules inside it are not read", () => {
    const { git, repo, root, libCommit, inRoot, inLib } = withNestedLib();
    inRoot(...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet", "--recursive");
    gitIn(repo, join(root, "lib", "vendor"), "update-index", "--skip-worktree", "v.js");
    rmSync(join(root, "lib", "vendor", "v.js"));
    inLib("sparse-checkout", "set", "--no-cone", "/*", "!/file");
    expect(git.notCheckedOut(root, "HEAD", {}, true)).toEqual({ lib: libCommit });
  });
});

describe("a .git that does not make its directory a checkout", () => {
  test("one that names a repository whose work tree is elsewhere leaves the submodule not checked out", () => {
    const { git, root, repo, libCommit, libDir } = withNestedLib();
    const away = join(dirname(repo.dir), "away");
    gitIn(repo, root, ...FILE_PROTOCOL, "clone", "--quiet", libDir, away);
    gitIn(repo, away, "config", "core.worktree", away);
    mkdirSync(join(root, "lib"), { recursive: true });
    writeFileSync(join(root, "lib", ".git"), `gitdir: ${join(away, ".git")}\n`);
    expect(git.notCheckedOut(root, "HEAD", {})).toEqual({ lib: libCommit });
  });

  test.each([
    ["an empty directory, which git passes over for the repository above", (path: string) => mkdirSync(path)],
    ["a file that names no repository", (path: string) => writeFileSync(path, "garbage\n")],
  ])("%s", (_what, make) => {
    const { git, root, libCommit } = withNestedLib();
    mkdirSync(join(root, "lib"), { recursive: true });
    make(join(root, "lib", ".git"));
    expect(git.notCheckedOut(root, "HEAD", {})).toEqual({ lib: libCommit });
  });
});

describe("a submodule inside a checked-out one", () => {
  test("is read against the commit recorded for the outer one, not against what is only staged there", () => {
    const { git, root, vendorCommit, inRoot, inLib, commitAll } = withNestedLib();
    inRoot(...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet");
    expect(git.notCheckedOut(root, "HEAD", {})).toEqual({ "lib/vendor": vendorCommit });
    inLib("update-index", "--cacheinfo", `160000,${NOWHERE},vendor`);
    expect(git.notCheckedOut(root, commitAll(), {})).toEqual({ "lib/vendor": vendorCommit });
    inLib("commit", "--quiet", "--message", "move vendor");
    expect(git.notCheckedOut(root, commitAll(), {})).toEqual({ "lib/vendor": NOWHERE });
  });

  test("is read against the outer one's HEAD when its repository lacks the recorded commit", () => {
    const { git, root, vendorCommit, inRoot } = withNestedLib();
    inRoot(...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet");
    const index = inRoot("rev-parse", "HEAD:README.md").trim();
    const tree = execFileSync("git", ["mktree"], {
      cwd: root,
      input: `100644 blob ${index}\tREADME.md\n160000 commit ${NOWHERE}\tlib\n`,
      encoding: "utf8",
    }).trim();
    expect(git.notCheckedOut(root, tree, {})).toEqual({ "lib/vendor": vendorCommit });
  });

  test("that an earlier answer could not name is left out while it is at the commit recorded then", () => {
    const { git, root, libCommit, vendorCommit, inRoot, inLib, commitAll } = withNestedLib();
    const before = git.notCheckedOut(root, "HEAD", {});
    expect(before).toEqual({ lib: libCommit });
    inRoot(...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet");
    expect(git.notCheckedOut(root, "HEAD", before)).toEqual({});
    // lib was checked out then, so vendor was read, and its absence from the answer says it was checked out.
    expect(git.notCheckedOut(root, "HEAD", {})).toEqual({ "lib/vendor": vendorCommit });
    // lib's repository does not hold the commit recorded then: nothing says what that recorded for vendor.
    expect(git.notCheckedOut(root, "HEAD", { lib: NOWHERE })).toEqual({ "lib/vendor": vendorCommit });
    // lib at another commit that records vendor as before, then at one that moves it.
    inLib("commit", "--quiet", "--allow-empty", "--message", "vendor stays");
    expect(git.notCheckedOut(root, commitAll(), before)).toEqual({});
    inLib("update-index", "--cacheinfo", `160000,${NOWHERE},vendor`);
    inLib("commit", "--quiet", "--message", "move vendor");
    expect(git.notCheckedOut(root, commitAll(), before)).toEqual({ "lib/vendor": NOWHERE });
  });
});

test("a submodule at a path that is not UTF-8, absent from the work tree, is named by that path", () => {
  const { git, repo, libCommit } = withNestedLib();
  const entry = Buffer.concat([
    Buffer.from(`160000 ${libCommit}\t`),
    Buffer.from("sub-café", "latin1"),
    Buffer.from("\n"),
  ]);
  execFileSync("git", ["update-index", "--index-info"], { cwd: repo.dir, env: repo.env, input: entry });
  repo.git("commit", "--quiet", "--message", "a submodule at a Latin-1 path");
  expect(git.notCheckedOut(repo.dir, "HEAD", {})).toMatchObject({ "sub-caf\udce9": libCommit });
});

test("a commit git cannot read throws", () => {
  const { git, root } = withNestedLib();
  expect(() => git.notCheckedOut(root, "no-such-commit", {})).toThrow();
});
