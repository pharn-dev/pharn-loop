// `alteredSubmodules` against real repositories (CORE-1368): the checked-out submodules that hold a file otherwise than
// their recorded commit does, by the bytes on disk. A filter, an attribute or a setting in the submodule's own git
// directory converts a file at its checkout, and git then shows no change there.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { createGit } from "../../src/git.js";
import { fakeLfsSettings } from "../support/fake-filters.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";

/** Lets `git submodule` clone from a path, which git refuses by default. */
const FILE_PROTOCOL = ["-c", "protocol.file.allow=always"];

/** A lib.js that `ident` converts, and `eol=crlf` and `working-tree-encoding` too. */
const LIB_JS = "// $Id$\nmodule.exports = 1;\n";

/** Runs git in `dir` with an identity of its own: the clone `submodule update` makes does not have the fixture's. */
function gitIn(repo: FixtureRepo, dir: string, ...args: string[]): string {
  const identity = ["-c", "user.name=pharn-loop fixture", "-c", "user.email=fixture@example.invalid"];
  return execFileSync("git", [...identity, ...args], { cwd: dir, env: repo.env, encoding: "utf8", stdio: "pipe" });
}

/**
 * A worktree of a repository whose submodule `lib`, with its own submodule `vendor`, holds `files`. `checkOut` empties
 * both and checks them out again, as a round and its setup command do.
 */
function withLib(files: Record<string, string> = { "lib.js": LIB_JS }) {
  const vendor = createFixtureRepo({ "v.js": LIB_JS });
  onTestFinished(vendor.cleanup);
  const lib = createFixtureRepo(files);
  onTestFinished(lib.cleanup);
  lib.git(...FILE_PROTOCOL, "submodule", "add", "--quiet", vendor.dir, "vendor");
  lib.git("commit", "--quiet", "--message", "add the submodule vendor");
  const repo = createFixtureRepo({ "README.md": "# app\n" });
  onTestFinished(repo.cleanup);
  repo.git(...FILE_PROTOCOL, "submodule", "add", "--quiet", lib.dir, "lib");
  repo.git("commit", "--quiet", "--message", "add the submodule lib");
  const root = join(dirname(repo.dir), "run");
  repo.git("worktree", "add", "--quiet", "--detach", root, "HEAD");
  const inLib = (...args: string[]): string => gitIn(repo, join(root, "lib"), ...args);
  const checkOut = (): void => {
    rmSync(join(root, "lib"), { recursive: true, force: true });
    mkdirSync(join(root, "lib"));
    gitIn(repo, root, ...FILE_PROTOCOL, "submodule", "update", "--init", "--quiet", "--recursive");
  };
  checkOut();
  const git = createGit(repo.env);
  return {
    repo,
    root,
    lib,
    git,
    inLib,
    checkOut,
    altered: (treeish = "HEAD"): Record<string, string> => git.alteredSubmodules(root, treeish),
    /** Writes `line` to the attributes file in the git directory of the submodule at `path`, which no commit holds. */
    infoAttributes: (line: string, path = "lib"): void => {
      const dir = join(gitIn(repo, join(root, path), "rev-parse", "--absolute-git-dir").trim(), "info");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "attributes"), `${line}\n`);
    },
  };
}

describe("a checked-out submodule whose files are as its recorded commit holds them", () => {
  test("is not named, whatever untracked file it holds, nor is one that is not checked out", () => {
    const { root, altered, inLib } = withLib();
    writeFileSync(join(root, "lib", "build.out"), "built\n");
    expect(altered()).toEqual({});
    writeFileSync(join(root, "lib", "vendor", "v.js"), "edited\n");
    inLib("submodule", "--quiet", "deinit", "--force", "vendor");
    writeFileSync(join(root, "lib", "vendor", "cache"), "left by setup\n");
    expect(altered()).toEqual({});
  });

  test("is not named for a file that is not there: `notCheckedOut` reads what its index leaves out", () => {
    const { root, altered } = withLib();
    rmSync(join(root, "lib", "lib.js"));
    expect(altered()).toEqual({});
  });

  test("is not named for what its own .gitattributes convert", () => {
    const { root, altered } = withLib({ "lib.js": LIB_JS, ".gitattributes": "lib.js text eol=crlf ident\n" });
    expect(readFileSync(join(root, "lib", "lib.js"), "utf8")).toMatch(/^\/\/ \$Id: [0-9a-f]{40} \$\r\n/);
    expect(altered()).toEqual({});
  });

  test("is not named for a file it keeps in Git LFS that holds the content its pointer names, and is for another", () => {
    const { repo, root, lib, altered, inLib } = withLib();
    const global = join(dirname(repo.dir), "gitconfig");
    for (const [key, value] of Object.entries(fakeLfsSettings(repo))) {
      repo.git("config", "--file", global, key, value);
      lib.git("config", key, value);
    }
    repo.env.GIT_CONFIG_GLOBAL = global;
    writeFileSync(join(lib.dir, ".gitattributes"), "*.bin filter=lfs -text\n");
    writeFileSync(join(lib.dir, "a.bin"), "content\n");
    lib.git("add", "--all");
    lib.git("commit", "--quiet", "--message", "in Git LFS");
    inLib("fetch", "--quiet");
    inLib("checkout", "--quiet", lib.git("rev-parse", "HEAD").trim());
    gitIn(repo, root, "commit", "--quiet", "--all", "--message", "lib with a file in Git LFS");
    expect(inLib("show", "HEAD:a.bin")).toContain("git-lfs.github.com/spec/v1");
    expect(readFileSync(join(root, "lib", "a.bin"), "utf8")).toBe("content\n");
    expect(altered()).toEqual({});
    writeFileSync(join(root, "lib", "a.bin"), "c0ntent\n");
    expect(Object.keys(altered())).toEqual(["lib"]);
  });
});

describe("a checked-out submodule that holds a file otherwise than its recorded commit does", () => {
  test.each([
    ["an ident attribute", "lib.js ident"],
    ["an eol attribute", "lib.js text eol=crlf"],
    ["a working-tree-encoding attribute", "lib.js working-tree-encoding=UTF-16BE"],
  ])("is named, though git shows no change, for %s in its own git directory", (_what, line) => {
    const { altered, inLib, infoAttributes, checkOut, git, root } = withLib();
    infoAttributes(line);
    expect(altered()).toEqual({});
    checkOut();
    expect(inLib("status", "--porcelain")).toBe("");
    expect(git.unrecordedSubmodules(root, "HEAD")).toEqual({});
    expect(Object.keys(altered())).toEqual(["lib"]);
  });

  test("is named for a smudge filter in its own git directory, which runs when it is checked out", () => {
    const { root, altered, inLib, infoAttributes, checkOut } = withLib();
    infoAttributes("lib.js filter=x");
    inLib("config", "filter.x.smudge", "sed s/1/2/");
    checkOut();
    expect(readFileSync(join(root, "lib", "lib.js"), "utf8")).toContain("exports = 2");
    expect(Object.keys(altered())).toEqual(["lib"]);
  });

  test("is named for core.autocrlf in its own configuration, and by the same id each time it is checked out so", () => {
    const { altered, inLib, checkOut } = withLib();
    inLib("config", "core.autocrlf", "true");
    checkOut();
    const first = altered();
    expect(Object.keys(first)).toEqual(["lib"]);
    checkOut();
    expect(altered()).toEqual(first);
    inLib("config", "core.autocrlf", "false");
    checkOut();
    expect(altered()).toEqual({});
  });

  test("is named for an edit and for another executable bit, each by an id of its own", () => {
    const { root, altered } = withLib();
    const file = join(root, "lib", "lib.js");
    chmodSync(file, 0o755);
    const executable = altered();
    expect(Object.keys(executable)).toEqual(["lib"]);
    writeFileSync(file, "module.exports = 2;\n");
    const edited = altered();
    expect(Object.keys(edited)).toEqual(["lib"]);
    expect(edited).not.toEqual(executable);
  });

  test("inside another is named by its path from the root, and the one that holds it is not", () => {
    const { altered, infoAttributes, checkOut } = withLib();
    infoAttributes("v.js ident", "lib/vendor");
    checkOut();
    expect(Object.keys(altered())).toEqual(["lib/vendor"]);
  });

  test("is named when its HEAD holds other files than the recorded commit, by an id that starts with that commit", () => {
    const { root, altered, inLib, lib } = withLib();
    writeFileSync(join(root, "lib", "lib.js"), "module.exports = 2;\n");
    inLib("commit", "--quiet", "--all", "--message", "two");
    const recorded = lib.git("rev-parse", "HEAD").trim();
    expect(altered()).toEqual({ lib: expect.stringMatching(new RegExp(`^${recorded} [0-9a-f]{40} [0-9a-f]{40}$`)) });
  });

  test("is not named for a HEAD at another commit with the recorded one's files", () => {
    const { altered, inLib } = withLib();
    inLib("commit", "--quiet", "--allow-empty", "--message", "empty");
    expect(altered()).toEqual({});
  });

  test("is named when its HEAD names no commit", () => {
    const { altered, inLib, lib } = withLib();
    inLib("symbolic-ref", "HEAD", "refs/heads/none");
    const recorded = lib.git("rev-parse", "HEAD").trim();
    expect(altered()).toEqual({ lib: expect.stringMatching(new RegExp(`^${recorded} none `)) });
  });
});
