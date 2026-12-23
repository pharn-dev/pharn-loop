// `notCheckedOut` against real repositories (CORE-1277): the submodules a turn's commit records that no gate command can
// run on, at any depth. What their directory holds is the other fact, `unrecordedSubmodules`.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { createGit } from "../../src/git.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";

/** Lets `git submodule` clone from a path, which git refuses by default. */
const FILE_PROTOCOL = ["-c", "protocol.file.allow=always"];

/** A commit no repository holds. */
const NOWHERE = "1".repeat(40);

/** The id of a submodule recorded at `commit` whose repository sets a sparse checkout, with these files not on disk. */
function leavesOut(commit: string, ...paths: string[]): string {
  const hash = createHash("sha1").update(paths.map((path) => `${path}\0`).join(""));
  return `${commit} ${hash.digest("hex")}`;
}

/** Runs git in `dir` with an identity of its own: the clone `submodule update` makes does not have the fixture's. */
function gitIn(repo: FixtureRepo, dir: string, ...args: string[]): string {
  const identity = ["-c", "user.name=pharn-loop fixture", "-c", "user.email=fixture@example.invalid"];
  return execFileSync("git", [...identity, ...args], { cwd: dir, env: repo.env, encoding: "utf8", stdio: "pipe" });
}

/**
 * A worktree of a repository whose submodule `lib` records its own submodule `vendor`: neither is checked out there.
 * `commitAll` commits what the worktree holds, as a turn does, and gives the commit.
 */
function withNestedLib(files: Record<string, string> = { file: "library\n" }) {
  const vendor = createFixtureRepo({ "v.js": "vendor\n" });
  onTestFinished(vendor.cleanup);
  const lib = createFixtureRepo(files);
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
    expect(git.notCheckedOut(root, "HEAD", {})).toEqual({ lib: leavesOut(libCommit, "file") });
    inLib("sparse-checkout", "disable");
    expect(git.notCheckedOut(root, "HEAD", {})).toEqual({});
  });

  test("is named when the sparse checkout is set in its configuration alone", () => {
    const { git, root, libCommit, inRoot, inLib } = withNestedLib();
    inRoot(...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet", "--recursive");
    inLib("config", "core.sparseCheckout", "true");
    expect(git.notCheckedOut(root, "HEAD", {})).toEqual({ lib: leavesOut(libCommit) });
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
  test("a checked-out submodule whose index leaves a file off the disk is named with its recorded commit and that file", () => {
    const { git, root, libCommit, inRoot, inLib } = withNestedLib();
    inRoot(...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet", "--recursive");
    inLib("update-index", "--skip-worktree", "file");
    rmSync(join(root, "lib", "file"));
    expect(git.notCheckedOut(root, "HEAD", {}, true)).toEqual({ lib: leavesOut(libCommit, "file") });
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
    expect(git.notCheckedOut(root, "HEAD", {}, true)).toEqual({ "lib/vendor": leavesOut(vendorCommit, "v.js") });
  });

  test("one that sets a sparse checkout is named, and so is a submodule inside it that leaves a file out (CORE-1376)", () => {
    const { git, repo, root, libCommit, vendorCommit, inRoot, inLib } = withNestedLib();
    inRoot(...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet", "--recursive");
    gitIn(repo, join(root, "lib", "vendor"), "update-index", "--skip-worktree", "v.js");
    rmSync(join(root, "lib", "vendor", "v.js"));
    inLib("sparse-checkout", "set", "--no-cone", "/*", "!/file");
    const named = { lib: leavesOut(libCommit, "file"), "lib/vendor": leavesOut(vendorCommit, "v.js") };
    expect(git.notCheckedOut(root, "HEAD", {}, true)).toEqual(named);
  });
});

describe("the id of a submodule whose repository sets a sparse checkout (CORE-1376)", () => {
  test("is the same each time it leaves out the same files, and another when it leaves out others or is not checked out", () => {
    const { git, root, libCommit, inRoot, inLib } = withNestedLib({ file: "library\n", other: "other\n" });
    const checkOut = (): void => {
      rmSync(join(root, "lib"), { recursive: true });
      mkdirSync(join(root, "lib"));
      inRoot(...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet");
    };
    checkOut();
    inLib("sparse-checkout", "set", "--no-cone", "/*", "!/file");
    const first = git.notCheckedOut(root, "HEAD", {}).lib;
    expect(first).toBe(leavesOut(libCommit, "file"));
    checkOut();
    expect(git.notCheckedOut(root, "HEAD", {}, true).lib).toBe(first);
    // The patterns a turn writes in lib's git directory, which the next checkout follows.
    inLib("sparse-checkout", "set", "--no-cone", "/*", "!/file", "!/other");
    checkOut();
    expect(git.notCheckedOut(root, "HEAD", {}, true).lib).toBe(leavesOut(libCommit, "file", "other"));
    inRoot("config", "submodule.lib.update", "none");
    checkOut();
    expect(git.notCheckedOut(root, "HEAD", {}, true).lib).toBe(libCommit);
  });

  test("counts a file that is gone however it went: removed, or taken out of its index too", () => {
    const { git, root, libCommit, inRoot, inLib } = withNestedLib({
      file: "library\n",
      other: "other\n",
      third: "3\n",
    });
    inRoot(...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet");
    inLib("sparse-checkout", "set", "--no-cone", "/*", "!/file");
    rmSync(join(root, "lib", "other"));
    expect(git.notCheckedOut(root, "HEAD", {}, true).lib).toBe(leavesOut(libCommit, "file", "other"));
    inLib("rm", "--quiet", "third");
    expect(git.notCheckedOut(root, "HEAD", {}, true).lib).toBe(leavesOut(libCommit, "file", "other", "third"));
  });

  test("is given after a later setup command to one that was sparse then and is not now, while a file is not there", () => {
    const { git, root, libCommit, inRoot, inLib } = withNestedLib({ file: "library\n", other: "other\n" });
    inRoot(...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet");
    inLib("sparse-checkout", "set", "--no-cone", "/*", "!/file");
    const before = git.notCheckedOut(root, "HEAD", {});
    inLib("sparse-checkout", "disable");
    expect(git.notCheckedOut(root, "HEAD", before, true)).not.toHaveProperty("lib");
    rmSync(join(root, "lib", "other"));
    expect(git.notCheckedOut(root, "HEAD", before, true).lib).toBe(leavesOut(libCommit, "other"));
    // One that was not sparse then: a file that is only gone is not read here (CORE-1375).
    expect(git.notCheckedOut(root, "HEAD", {}, true)).not.toHaveProperty("lib");
  });

  test("is read in a partial clone that lacks the contents of the files left out, fetching none", () => {
    const { git, repo, root, libDir, inLib, commitAll } = withNestedLib();
    mkdirSync(join(libDir, "out"));
    writeFileSync(join(libDir, "out", "b.js"), "b\n");
    gitIn(repo, libDir, "add", "--all");
    gitIn(repo, libDir, "commit", "--quiet", "--message", "out");
    gitIn(repo, libDir, "config", "uploadpack.allowFilter", "true");
    rmSync(join(root, "lib"), { recursive: true });
    const clone = ["clone", "--quiet", "--filter=blob:none", "--sparse", `file://${libDir}`, "lib"];
    gitIn(repo, root, ...FILE_PROTOCOL, ...clone);
    const missing = (): string => inLib("rev-list", "--objects", "--missing=print", "HEAD", "--", "out");
    const lacked = missing();
    expect(lacked).toContain("?");
    const head = inLib("rev-parse", "HEAD").trim();
    expect(git.notCheckedOut(root, commitAll(), {}).lib).toBe(leavesOut(head, "out/b.js"));
    expect(missing()).toBe(lacked);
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

  test("that sets a sparse checkout is read too, also when the earlier answer names the outer one: it was read then", () => {
    const { git, root, libCommit, vendorCommit, inRoot, inLib } = withNestedLib();
    inRoot(...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet", "--recursive");
    inLib("sparse-checkout", "set", "--no-cone", "/*", "!/file");
    const lib = leavesOut(libCommit, "file");
    const before = git.notCheckedOut(root, "HEAD", {});
    expect(before).toEqual({ lib });
    inLib("submodule", "--quiet", "deinit", "--force", "vendor");
    expect(git.notCheckedOut(root, "HEAD", before)).toEqual({ lib, "lib/vendor": vendorCommit });
    // Also once lib sets no sparse checkout any more.
    inLib("sparse-checkout", "disable");
    expect(git.notCheckedOut(root, "HEAD", before)).toEqual({ "lib/vendor": vendorCommit });
  });

  test("that an earlier answer could not name is named after a later setup command when it leaves files out (CORE-1376)", () => {
    const { git, root, libCommit, vendorCommit, inRoot, inLib } = withNestedLib();
    const before = git.notCheckedOut(root, "HEAD", {});
    expect(before).toEqual({ lib: libCommit });
    inRoot(...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet", "--recursive");
    inLib("-C", "vendor", "sparse-checkout", "set", "--no-cone", "/*", "!/v.js");
    expect(git.notCheckedOut(root, "HEAD", before)).toEqual({});
    const named = { "lib/vendor": leavesOut(vendorCommit, "v.js") };
    expect(git.notCheckedOut(root, "HEAD", before, true)).toEqual(named);
    // Marked skip-worktree and gone, with no sparse checkout, it is the same.
    inLib("-C", "vendor", "sparse-checkout", "disable");
    expect(git.notCheckedOut(root, "HEAD", before, true)).toEqual({});
    inLib("-C", "vendor", "update-index", "--skip-worktree", "v.js");
    rmSync(join(root, "lib", "vendor", "v.js"));
    expect(git.notCheckedOut(root, "HEAD", before, true)).toEqual(named);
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

describe("a checked-out submodule whose git directory is not the run's (CORE-1375)", () => {
  /** Has the submodule at `path`, checked out, use a copy of its git directory at `at`. */
  function keptAt(root: string, path: string, at: string): void {
    const from = execFileSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: join(root, path), encoding: "utf8" });
    cpSync(from.trim(), at, { recursive: true });
    execFileSync("git", ["config", "--file", join(at, "config"), "core.worktree", join(root, path)]);
    writeFileSync(join(root, path, ".git"), `gitdir: ${at}\n`);
  }

  test("is named with its recorded commit and elsewhere, after the hash of a sparse one, and its own submodules are read", () => {
    const { git, repo, root, libCommit, vendorCommit, inRoot, inLib } = withNestedLib();
    inRoot(...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet", "--recursive");
    keptAt(root, "lib", join(dirname(repo.dir), "elsewhere"));
    const lib = `${libCommit} elsewhere`;
    // vendor's git directory is still under the run's modules/.
    expect(git.notCheckedOut(root, "HEAD", {})).toEqual({ lib });
    expect(git.notCheckedOut(root, "HEAD", { lib }, true)).toEqual({ lib });
    inLib("submodule", "--quiet", "deinit", "--force", "vendor");
    expect(git.notCheckedOut(root, "HEAD", { lib })).toEqual({ lib, "lib/vendor": vendorCommit });
    inLib("config", "core.sparseCheckout", "true");
    rmSync(join(root, "lib/file"));
    expect(git.notCheckedOut(root, "HEAD", { lib })).toMatchObject({
      lib: `${leavesOut(libCommit, "file")} elsewhere`,
    });
  });

  test("is named inside another one, unless it is at the commit recorded for one that was not checked out before", () => {
    const { git, repo, root, libCommit, vendorCommit, inRoot } = withNestedLib();
    const before = git.notCheckedOut(root, "HEAD", {});
    expect(before).toEqual({ lib: libCommit });
    inRoot(...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet", "--recursive");
    keptAt(root, "lib/vendor", join(dirname(repo.dir), "elsewhere"));
    const named = { "lib/vendor": `${vendorCommit} elsewhere` };
    expect(git.notCheckedOut(root, "HEAD", {})).toEqual(named);
    expect(git.notCheckedOut(root, "HEAD", before)).toEqual({});
    expect(git.notCheckedOut(root, "HEAD", before, true)).toEqual(named);
  });

  test("counts as the run's in the submodule's own .git directory, and in that of the one that holds it", () => {
    const { git, root, libDir, inRoot, inLib } = withNestedLib();
    rmSync(join(root, "lib"), { recursive: true });
    inRoot(...FILE_PROTOCOL, "clone", "--quiet", libDir, "lib");
    inLib(...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet");
    expect(git.notCheckedOut(root, "HEAD", {})).toEqual({});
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
