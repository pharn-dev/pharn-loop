// `unrecordedSubmodules` against real repositories (CORE-1262): a turn's commit records a submodule as a commit, never
// its files, and holds nothing of a submodule's directory that holds no repository. The fact names each submodule whose
// directory does not hold exactly what the commit records for it, at any depth, so the driver can tell a turn whose gate
// would run on files the squash does not hold, or not run on a commit it records (CORE-1277).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { createGit } from "../../src/git.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";

/** Lets `git submodule` clone from a path, which git refuses by default. */
const FILE_PROTOCOL = ["-c", "protocol.file.allow=always"];

/** A fixture repository whose submodule `lib`, made from `files`, is checked out and committed at the base. */
function withLib(files: Record<string, string> = { file: "library\n" }): { repo: FixtureRepo; lib: FixtureRepo } {
  const lib = createFixtureRepo(files);
  onTestFinished(lib.cleanup);
  const repo = createFixtureRepo({ "README.md": "# app\n" });
  onTestFinished(repo.cleanup);
  repo.git(...FILE_PROTOCOL, "submodule", "add", "--quiet", lib.dir, "lib");
  repo.git("commit", "--quiet", "--message", "add the submodule lib");
  return { repo, lib };
}

/**
 * Runs git in `dir`, a submodule's checkout, with an identity of its own: the clone `submodule add` makes does not have
 * the fixture's, and the isolated environment reads no global one.
 */
function gitIn(repo: FixtureRepo, dir: string, ...args: string[]): string {
  const identity = ["-c", "user.name=pharn-loop fixture", "-c", "user.email=fixture@example.invalid"];
  return execFileSync("git", [...identity, ...args], { cwd: dir, env: repo.env, encoding: "utf8", stdio: "pipe" });
}

/** A second worktree of `repo` at its HEAD, where no submodule is checked out: each one's directory is empty. */
function bareWorktree(repo: FixtureRepo): string {
  const path = join(dirname(repo.dir), "bare");
  repo.git("worktree", "add", "--quiet", "--detach", path, "HEAD");
  return path;
}

function head(repo: FixtureRepo): string {
  return repo.git("rev-parse", "HEAD").trim();
}

/** The commit `commit` records for the submodule at `path`. */
function recorded(repo: FixtureRepo, commit: string, path: string): string {
  return repo.git("rev-parse", `${commit}:${path}`).trim();
}

describe("a checked-out submodule", () => {
  test("that holds what the commit records is not named", () => {
    const { repo } = withLib();
    expect(createGit(repo.env).unrecordedSubmodules(repo.dir, head(repo))).toEqual({});
  });

  test("with an edit not committed inside it is named, with the recorded commit and the id of the files it holds", () => {
    const { repo } = withLib();
    const git = createGit(repo.env);
    writeFileSync(join(repo.dir, "lib", "file"), "edited\n");
    expect(git.unrecordedSubmodules(repo.dir, head(repo))).toEqual({
      lib: `${recorded(repo, head(repo), "lib")} ${git.tree(join(repo.dir, "lib"))}`,
    });
  });

  test("with the same files, recorded at another commit, gets another id", () => {
    const { repo } = withLib();
    const git = createGit(repo.env);
    const lib = join(repo.dir, "lib");
    writeFileSync(join(lib, "untracked.txt"), "left by setup\n");
    const before = git.unrecordedSubmodules(repo.dir, head(repo));
    // A second commit inside lib with the first one's tree, made from objects alone: lib's files stay as they are.
    const again = gitIn(repo, lib, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "again").trim();
    repo.git("update-index", "--cacheinfo", `160000,${again},lib`);
    repo.git("commit", "--quiet", "--message", "record the second commit");
    const after = git.unrecordedSubmodules(repo.dir, head(repo));
    expect(Object.keys(after)).toEqual(["lib"]);
    expect(after.lib).not.toBe(before.lib);
    expect(after.lib).toBe(`${again} ${git.tree(lib)}`);
    expect(before.lib).toBe(`${recorded(repo, "HEAD~1", "lib")} ${git.tree(lib)}`);
  });

  test("with an untracked file is named, and one the submodule ignores is not", () => {
    const { repo } = withLib({ file: "library\n", ".gitignore": "*.log\n" });
    const git = createGit(repo.env);
    writeFileSync(join(repo.dir, "lib", "debug.log"), "ignored\n");
    expect(git.unrecordedSubmodules(repo.dir, head(repo))).toEqual({});
    writeFileSync(join(repo.dir, "lib", "new.js"), "new\n");
    expect(Object.keys(git.unrecordedSubmodules(repo.dir, head(repo)))).toEqual(["lib"]);
  });

  test("with a commit inside it is named against a commit that records its old one, and not against one that records it", () => {
    const { repo } = withLib();
    const git = createGit(repo.env);
    const before = head(repo);
    writeFileSync(join(repo.dir, "lib", "file"), "library, mul\n");
    gitIn(repo, join(repo.dir, "lib"), "commit", "--quiet", "--all", "--message", "mul");
    // As a commit that does not stage lib leaves it: the superproject's next commit still records the old commit.
    repo.git("commit", "--quiet", "--allow-empty", "--message", "the old commit still recorded");
    expect(Object.keys(git.unrecordedSubmodules(repo.dir, head(repo)))).toEqual(["lib"]);
    expect(Object.keys(git.unrecordedSubmodules(repo.dir, before))).toEqual(["lib"]);
    repo.git("commit", "--quiet", "--all", "--message", "record the new commit");
    expect(git.unrecordedSubmodules(repo.dir, head(repo))).toEqual({});
  });

  test("whose recorded commit its repository does not hold is named", () => {
    const { repo } = withLib();
    const missing = "1234567890123456789012345678901234567890";
    repo.git("update-index", "--cacheinfo", `160000,${missing},lib`);
    repo.git("commit", "--quiet", "--message", "record a commit lib does not hold");
    expect(Object.keys(createGit(repo.env).unrecordedSubmodules(repo.dir, head(repo)))).toEqual(["lib"]);
  });

  test("whose repository was moved away is named for the files its directory holds", () => {
    const { repo } = withLib();
    renameSync(join(repo.dir, "lib", ".git"), join(dirname(repo.dir), "lib-git"));
    const unrecorded = createGit(repo.env).unrecordedSubmodules(repo.dir, head(repo));
    expect(Object.keys(unrecorded)).toEqual(["lib"]);
    expect(unrecorded.lib).toMatch(new RegExp(`^${recorded(repo, head(repo), "lib")} files:[0-9a-f]{40}$`));
  });

  test("inside a checked-out submodule is named by its path from the root, and the one that holds it is not", () => {
    const vendor = createFixtureRepo({ "v.js": "vendor\n" });
    onTestFinished(vendor.cleanup);
    const { repo, lib } = withLib();
    lib.git(...FILE_PROTOCOL, "submodule", "add", "--quiet", vendor.dir, "vendor");
    lib.git("commit", "--quiet", "--message", "add the submodule vendor");
    gitIn(repo, join(repo.dir, "lib"), "pull", "--quiet", "origin", "main");
    gitIn(repo, join(repo.dir, "lib"), ...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet");
    repo.git("commit", "--quiet", "--all", "--message", "lib with vendor");
    const git = createGit(repo.env);
    expect(git.unrecordedSubmodules(repo.dir, head(repo))).toEqual({});
    writeFileSync(join(repo.dir, "lib", "vendor", "v.js"), "edited\n");
    expect(git.unrecordedSubmodules(repo.dir, head(repo))).toEqual({
      "lib/vendor": `${gitIn(repo, join(repo.dir, "lib"), "rev-parse", "HEAD:vendor").trim()} ${git.tree(join(repo.dir, "lib", "vendor"))}`,
    });
  });

  test("whose own submodule moved to another commit with the same files is named with it, though its .gitmodules says ignore = all", () => {
    const vendor = createFixtureRepo({ "v.js": "vendor\n" });
    onTestFinished(vendor.cleanup);
    const { repo, lib } = withLib();
    lib.git(...FILE_PROTOCOL, "submodule", "add", "--quiet", vendor.dir, "vendor");
    lib.git("config", "-f", ".gitmodules", "submodule.vendor.ignore", "all");
    lib.git("commit", "--quiet", "--all", "--message", "add the submodule vendor");
    const checkout = join(repo.dir, "lib");
    gitIn(repo, checkout, "pull", "--quiet", "origin", "main");
    gitIn(repo, checkout, ...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet");
    repo.git("commit", "--quiet", "--all", "--message", "lib with vendor");
    const git = createGit(repo.env);
    const commit = head(repo);
    expect(git.unrecordedSubmodules(repo.dir, commit)).toEqual({});
    gitIn(repo, join(checkout, "vendor"), "commit", "--quiet", "--allow-empty", "--message", "the same files");
    // lib's commit records vendor's old commit: the superproject's commit, which records lib's, does not hold the move.
    // git shows nothing of it in lib, so vendor is named too, with lib's id: it counts for a turn when lib does.
    const id = `${recorded(repo, commit, "lib")} ${git.tree(checkout)}`;
    expect(gitIn(repo, checkout, "status", "--porcelain")).toBe("");
    expect(git.unrecordedSubmodules(repo.dir, commit)).toEqual({ lib: id, "lib/vendor": id });
    // Committed in lib, which takes --force from git 2.54, and lib's commit in the superproject: nothing is named.
    gitIn(repo, checkout, "add", "--force", "vendor");
    gitIn(repo, checkout, "commit", "--quiet", "--message", "record the move");
    repo.git("commit", "--quiet", "--all", "--message", "record lib");
    expect(git.unrecordedSubmodules(repo.dir, head(repo))).toEqual({});
  });

  test("whose own submodule moved and holds an untracked file keeps that one's own id, also once lib records the move", () => {
    const vendor = createFixtureRepo({ "v.js": "vendor\n" });
    onTestFinished(vendor.cleanup);
    const { repo, lib } = withLib();
    lib.git(...FILE_PROTOCOL, "submodule", "add", "--quiet", vendor.dir, "vendor");
    lib.git("commit", "--quiet", "--message", "add the submodule vendor");
    const checkout = join(repo.dir, "lib");
    gitIn(repo, checkout, "pull", "--quiet", "origin", "main");
    gitIn(repo, checkout, ...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet");
    repo.git("commit", "--quiet", "--all", "--message", "lib with vendor");
    const git = createGit(repo.env);
    gitIn(repo, join(checkout, "vendor"), "commit", "--quiet", "--allow-empty", "--message", "the same files");
    writeFileSync(join(checkout, "vendor", "untracked.txt"), "left by setup\n");
    const before = git.unrecordedSubmodules(repo.dir, head(repo));
    const own = `${gitIn(repo, join(checkout, "vendor"), "rev-parse", "HEAD").trim()} ${git.tree(join(checkout, "vendor"))}`;
    expect(before).toEqual({
      lib: `${recorded(repo, head(repo), "lib")} ${git.tree(checkout)}`,
      "lib/vendor": own,
    });
    // The move committed in lib, and lib's commit in the superproject: only the file setup left is named, unchanged, so
    // a turn that did this is not red for it.
    gitIn(repo, checkout, "commit", "--quiet", "--all", "--message", "record the move");
    repo.git("commit", "--quiet", "--all", "--message", "record lib");
    expect(git.unrecordedSubmodules(repo.dir, head(repo))).toEqual({ "lib/vendor": own });
  });

  test("whose own submodule, not checked out, is staged at another commit names that one with its own id, whatever it holds", () => {
    const vendor = createFixtureRepo({ "v.js": "vendor\n" });
    onTestFinished(vendor.cleanup);
    const { repo, lib } = withLib();
    lib.git(...FILE_PROTOCOL, "submodule", "add", "--quiet", vendor.dir, "vendor");
    lib.git("commit", "--quiet", "--message", "add the submodule vendor");
    const checkout = join(repo.dir, "lib");
    gitIn(repo, checkout, "pull", "--quiet", "origin", "main");
    repo.git("commit", "--quiet", "--all", "--message", "lib with vendor, not checked out");
    const git = createGit(repo.env);
    const other = "1234567890123456789012345678901234567890";
    const vendorCommit = gitIn(repo, checkout, "rev-parse", "HEAD:vendor").trim();
    expect(git.unrecordedSubmodules(repo.dir, head(repo))).toEqual({ "lib/vendor": `${vendorCommit} empty` });
    gitIn(repo, checkout, "update-index", "--cacheinfo", `160000,${other},vendor`);
    const id = `${recorded(repo, head(repo), "lib")} ${git.tree(checkout)}`;
    expect(git.unrecordedSubmodules(repo.dir, head(repo))).toEqual({ lib: id, "lib/vendor": `${other} empty` });
    // lib's id does not follow the files in vendor's directory: vendor's own does, so a turn that adds one is red.
    writeFileSync(join(checkout, "vendor", "mul.js"), "mul\n");
    const after = git.unrecordedSubmodules(repo.dir, head(repo));
    expect(after).toEqual({
      lib: id,
      "lib/vendor": expect.stringMatching(new RegExp(`^${other} files:[0-9a-f]{40}$`)),
    });
    // The move committed in lib, and lib's commit in the superproject: lib holds what is recorded, and vendor, which
    // nothing ran on, is still named at the commit it moved to.
    rmSync(join(checkout, "vendor", "mul.js"));
    gitIn(repo, checkout, "commit", "--quiet", "--message", "move vendor");
    repo.git("commit", "--quiet", "--all", "--message", "record lib");
    expect(git.unrecordedSubmodules(repo.dir, head(repo))).toEqual({ "lib/vendor": `${other} empty` });
  });

  test("that is named is still read below: a file in the directory of its own submodule names that one too", () => {
    const vendor = createFixtureRepo({ "v.js": "vendor\n" });
    onTestFinished(vendor.cleanup);
    const { repo, lib } = withLib();
    lib.git(...FILE_PROTOCOL, "submodule", "add", "--quiet", vendor.dir, "vendor");
    lib.git("commit", "--quiet", "--message", "add the submodule vendor");
    gitIn(repo, join(repo.dir, "lib"), "pull", "--quiet", "origin", "main");
    repo.git("commit", "--quiet", "--all", "--message", "lib with vendor, not checked out");
    const git = createGit(repo.env);
    const vendorCommit = gitIn(repo, join(repo.dir, "lib"), "rev-parse", "HEAD:vendor").trim();
    expect(git.unrecordedSubmodules(repo.dir, head(repo))).toEqual({ "lib/vendor": `${vendorCommit} empty` });
    writeFileSync(join(repo.dir, "lib", "untracked.txt"), "left by setup\n");
    writeFileSync(join(repo.dir, "lib", "vendor", "mul.js"), "mul\n");
    const unrecorded = git.unrecordedSubmodules(repo.dir, head(repo));
    expect(Object.keys(unrecorded).sort()).toEqual(["lib", "lib/vendor"]);
    expect(unrecorded["lib/vendor"]).toMatch(new RegExp(`^${vendorCommit} files:[0-9a-f]{40}$`));
  });
});

describe("a submodule that is not checked out", () => {
  test("whose directory is empty, or absent, is named as empty, with the recorded commit", () => {
    const { repo } = withLib();
    const path = bareWorktree(repo);
    const git = createGit(repo.env);
    const empty = { lib: `${recorded(repo, head(repo), "lib")} empty` };
    expect(git.unrecordedSubmodules(path, head(repo))).toEqual(empty);
    rmSync(join(path, "lib"), { recursive: true });
    expect(git.unrecordedSubmodules(path, head(repo))).toEqual(empty);
  });

  test("gets another id when its recorded commit moves, to a commit no repository holds too", () => {
    const { repo } = withLib();
    const path = bareWorktree(repo);
    const missing = "1234567890123456789012345678901234567890";
    const before = head(repo);
    repo.git("update-index", "--cacheinfo", `160000,${missing},lib`);
    repo.git("commit", "--quiet", "--message", "move lib");
    const git = createGit(repo.env);
    expect(git.unrecordedSubmodules(path, before)).toEqual({ lib: `${recorded(repo, before, "lib")} empty` });
    expect(git.unrecordedSubmodules(path, head(repo))).toEqual({ lib: `${missing} empty` });
  });

  test("inside one that was not checked out for an earlier answer is left out while it is empty and did not move", () => {
    const vendor = createFixtureRepo({ "v.js": "vendor\n" });
    onTestFinished(vendor.cleanup);
    const { repo, lib } = withLib();
    lib.git(...FILE_PROTOCOL, "submodule", "add", "--quiet", vendor.dir, "vendor");
    lib.git("commit", "--quiet", "--message", "add the submodule vendor");
    gitIn(repo, join(repo.dir, "lib"), "pull", "--quiet", "origin", "main");
    repo.git("commit", "--quiet", "--all", "--message", "lib with vendor");
    const git = createGit(repo.env);
    const path = bareWorktree(repo);
    const inPath = (...args: string[]): string => gitIn(repo, path, ...args);
    const inLib = (...args: string[]): string => gitIn(repo, join(path, "lib"), ...args);
    /** What is named after the work tree's changes are committed, as an answer later than `before`. */
    const namedSince = (before: Record<string, string> | null): string[] => {
      inPath("commit", "--quiet", "--all", "--allow-empty", "--message", "a turn");
      return Object.keys(git.unrecordedSubmodules(path, inPath("rev-parse", "HEAD").trim(), before));
    };
    const libCommit = recorded(repo, head(repo), "lib");
    const before = git.unrecordedSubmodules(path, head(repo));
    expect(before).toEqual({ lib: `${libCommit} empty` });

    // lib checked out, and vendor not: an answer from before lib was there could not name vendor.
    inPath(...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet");
    expect(namedSince(null)).toEqual(["lib/vendor"]);
    expect(namedSince(before)).toEqual([]);
    expect(namedSince({ lib: `${libCommit} files:${"a".repeat(40)}` })).toEqual([]);
    // It was checked out then, clean or with a change: vendor was read, and is named.
    expect(namedSince({})).toEqual(["lib/vendor"]);
    expect(namedSince({ lib: `${libCommit} ${"a".repeat(40)}` })).toEqual(["lib/vendor"]);
    // lib's repository does not hold the commit recorded then: nothing says what it recorded for vendor.
    expect(namedSince({ lib: `${"1".repeat(40)} empty` })).toEqual(["lib/vendor"]);
    // lib at another commit that records vendor as before.
    inLib("commit", "--quiet", "--allow-empty", "--message", "vendor stays");
    expect(namedSince(before)).toEqual([]);
    // A file in vendor's directory, then vendor moved by a commit in lib.
    writeFileSync(join(path, "lib", "vendor", "mul.js"), "mul\n");
    expect(namedSince(before)).toEqual(["lib/vendor"]);
    rmSync(join(path, "lib", "vendor", "mul.js"));
    inLib("update-index", "--cacheinfo", `160000,${"1".repeat(40)},vendor`);
    inLib("commit", "--quiet", "--message", "move vendor");
    expect(namedSince(before)).toEqual(["lib/vendor"]);
  });

  test("by git submodule deinit is named as empty, and not once it is checked out again", () => {
    const { repo } = withLib();
    const git = createGit(repo.env);
    expect(git.unrecordedSubmodules(repo.dir, head(repo))).toEqual({});
    repo.git("submodule", "--quiet", "deinit", "--force", "lib");
    expect(git.unrecordedSubmodules(repo.dir, head(repo))).toEqual({
      lib: `${recorded(repo, head(repo), "lib")} empty`,
    });
    repo.git(...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet");
    expect(git.unrecordedSubmodules(repo.dir, head(repo))).toEqual({});
  });

  test("whose directory holds a file is named, with an id that follows the files and their content", () => {
    const { repo } = withLib();
    const path = bareWorktree(repo);
    const git = createGit(repo.env);
    mkdirSync(join(path, "lib", "deep"), { recursive: true });
    expect(git.unrecordedSubmodules(path, head(repo))).toEqual({
      lib: `${recorded(repo, head(repo), "lib")} empty`,
    });
    writeFileSync(join(path, "lib", "deep", "mul.js"), "a\n");
    const first = git.unrecordedSubmodules(path, head(repo));
    expect(Object.keys(first)).toEqual(["lib"]);
    expect(first.lib).toMatch(new RegExp(`^${recorded(repo, head(repo), "lib")} files:[0-9a-f]{40}$`));
    expect(git.unrecordedSubmodules(path, head(repo))).toEqual(first);
    writeFileSync(join(path, "lib", "deep", "mul.js"), "b\n");
    expect(git.unrecordedSubmodules(path, head(repo)).lib).not.toBe(first.lib);
  });

  test("whose directory holds a file is named with an id that follows its permission bits too", () => {
    const { repo } = withLib();
    const path = bareWorktree(repo);
    const git = createGit(repo.env);
    mkdirSync(join(path, "lib"), { recursive: true });
    const file = join(path, "lib", "run.sh");
    writeFileSync(file, "echo ok\n");
    chmodSync(file, 0o644);
    const before = git.unrecordedSubmodules(path, head(repo));
    expect(Object.keys(before)).toEqual(["lib"]);
    // The same bytes, made executable: a gate command could run it now.
    chmodSync(file, 0o755);
    const after = git.unrecordedSubmodules(path, head(repo));
    expect(Object.keys(after)).toEqual(["lib"]);
    expect(after.lib).not.toBe(before.lib);
    chmodSync(file, 0o644);
    expect(git.unrecordedSubmodules(path, head(repo))).toEqual(before);
  });

  test("with a file in the place of its directory is named", () => {
    const { repo } = withLib();
    const path = bareWorktree(repo);
    rmSync(join(path, "lib"), { recursive: true });
    writeFileSync(join(path, "lib"), "a file\n");
    expect(Object.keys(createGit(repo.env).unrecordedSubmodules(path, head(repo)))).toEqual(["lib"]);
  });
});

describe("the submodules a tree records", () => {
  test("are found under a subdirectory", () => {
    const { repo, lib } = withLib();
    const git = createGit(repo.env);
    const commit = lib.git("rev-parse", "HEAD").trim();
    repo.git("update-index", "--add", "--cacheinfo", `160000,${commit},vendor/x/lib`);
    repo.git("commit", "--quiet", "--message", "record lib under vendor/x");
    expect(git.gitlinks(repo.dir, head(repo))).toEqual([
      { path: "lib", commit },
      { path: "vendor/x/lib", commit },
    ]);
    // vendor/x/lib is not checked out, and its directory holds a file.
    mkdirSync(join(repo.dir, "vendor", "x", "lib"), { recursive: true });
    writeFileSync(join(repo.dir, "vendor", "x", "lib", "mul.js"), "mul\n");
    expect(git.unrecordedSubmodules(repo.dir, head(repo))).toEqual({
      "vendor/x/lib": expect.stringMatching(new RegExp(`^${commit} files:[0-9a-f]{40}$`)),
    });
  });

  test("are read without listing its files: a tree whose file listing is over 64 MiB is read", () => {
    const { repo } = withLib();
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: repo.dir,
      env: repo.env,
      input: "x\n",
      encoding: "utf8",
    }).trim();
    // 17,000 files with names of 4 KB: a listing of every file is about 68 MiB.
    const name = "a".repeat(4000);
    const entries = Array.from({ length: 17_000 }, (_, i) => `100644 blob ${blob}\t${name}${i}\n`).join("");
    const tree = execFileSync("git", ["mktree"], {
      cwd: repo.dir,
      env: repo.env,
      input: entries,
      encoding: "utf8",
    }).trim();
    expect(createGit(repo.env).unrecordedSubmodules(repo.dir, tree)).toEqual({});
  });
});

test("throws when git cannot read the commit", () => {
  const { repo } = withLib();
  expect(() => createGit(repo.env).unrecordedSubmodules(repo.dir, "no-such-commit")).toThrow();
});

// CORE-1270: a name that is not UTF-8, such as `café` with its é written in Latin-1, is read as its bytes. Linux takes
// such a name on disk and macOS refuses it, so a row that needs the file is skipped elsewhere with `runIf`.
describe("a path that is not UTF-8", () => {
  /** `name` with its é written in Latin-1: the byte 0xE9, which is not UTF-8. */
  const latin1 = (name: string): Buffer => Buffer.from(name, "latin1");

  test("a UTF-8 name gives the id it gave when names were read as text", () => {
    const { repo } = withLib();
    const path = bareWorktree(repo);
    // ａ (U+FF41) sorts after 𐂀 (U+10080) as text and before it as bytes: the id keeps the order as text.
    writeFileSync(join(path, "lib", "\uff41.js"), "a\n");
    writeFileSync(join(path, "lib", "\u{10080}.js"), "b\n");
    for (const name of ["\uff41.js", "\u{10080}.js"]) chmodSync(join(path, "lib", name), 0o644);
    const sha1 = (data: string): string => createHash("sha1").update(data).digest("hex");
    const entries = [`\u{10080}.js\0f:644:${sha1("b\n")}`, `\uff41.js\0f:644:${sha1("a\n")}`];
    expect(createGit(repo.env).unrecordedSubmodules(path, head(repo))).toEqual({
      lib: `${recorded(repo, head(repo), "lib")} files:${sha1(entries.join("\0"))}`,
    });
  });

  test("a submodule recorded at such a path and absent from the work tree is read as that path, and named as empty", () => {
    const { repo, lib } = withLib();
    const commit = lib.git("rev-parse", "HEAD").trim();
    const entry = Buffer.concat([Buffer.from(`160000 ${commit}\t`), latin1("sub-café"), Buffer.from("\n")]);
    execFileSync("git", ["update-index", "--add", "--index-info"], { cwd: repo.dir, env: repo.env, input: entry });
    repo.git("commit", "--quiet", "--message", "a submodule at a Latin-1 path");
    const git = createGit(repo.env);
    expect(git.gitlinks(repo.dir, head(repo))).toContainEqual({ path: "sub-caf\udce9", commit });
    const empty = { "sub-caf\udce9": `${commit} empty` };
    expect(git.unrecordedSubmodules(repo.dir, head(repo))).toEqual(empty);
    // The name the path had when it was decoded: a directory there is another one.
    mkdirSync(join(repo.dir, "sub-caf\ufffd"));
    writeFileSync(join(repo.dir, "sub-caf\ufffd", "mul.js"), "mul\n");
    expect(git.unrecordedSubmodules(repo.dir, head(repo))).toEqual(empty);
  });

  test.runIf(process.platform === "linux")(
    "a submodule that is not checked out and holds only a file whose name is not UTF-8 is named, by that name's bytes",
    () => {
      const { repo } = withLib();
      const path = bareWorktree(repo);
      const git = createGit(repo.env);
      const lib = join(path, "lib");
      writeFileSync(Buffer.concat([Buffer.from(`${lib}/`), latin1("café.js")]), "a\n");
      const first = git.unrecordedSubmodules(path, head(repo));
      expect(Object.keys(first)).toEqual(["lib"]);
      // Another name that is not UTF-8, the same content: another file, so another id.
      renameSync(
        Buffer.concat([Buffer.from(`${lib}/`), latin1("café.js")]),
        Buffer.concat([Buffer.from(`${lib}/`), latin1("cafë.js")]),
      );
      expect(Object.keys(git.unrecordedSubmodules(path, head(repo)))).toEqual(["lib"]);
      expect(git.unrecordedSubmodules(path, head(repo)).lib).not.toBe(first.lib);
    },
  );

  test.runIf(process.platform === "linux")(
    "a submodule at such a path that is not checked out and holds a file is named by that path, as pathText gives it",
    () => {
      const { repo, lib } = withLib();
      const commit = lib.git("rev-parse", "HEAD").trim();
      const entry = Buffer.concat([Buffer.from(`160000 ${commit}\t`), latin1("sub-café"), Buffer.from("\n")]);
      execFileSync("git", ["update-index", "--add", "--index-info"], { cwd: repo.dir, env: repo.env, input: entry });
      repo.git("commit", "--quiet", "--message", "a submodule at a Latin-1 path");
      const dir = Buffer.concat([Buffer.from(`${repo.dir}/`), latin1("sub-café")]);
      mkdirSync(dir);
      writeFileSync(Buffer.concat([dir, Buffer.from("/mul.js")]), "mul\n");
      const unrecorded = createGit(repo.env).unrecordedSubmodules(repo.dir, head(repo));
      expect(Object.keys(unrecorded)).toEqual(["sub-caf\udce9"]);
      expect(unrecorded["sub-caf\udce9"]).toMatch(new RegExp(`^${commit} files:[0-9a-f]{40}$`));
      // Checked out, it stops the read, as it stops `tree`: git cannot be started there.
      mkdirSync(Buffer.concat([dir, Buffer.from("/.git")]));
      expect(() => createGit(repo.env).unrecordedSubmodules(repo.dir, head(repo))).toThrow("its path is not UTF-8");
    },
  );
});
