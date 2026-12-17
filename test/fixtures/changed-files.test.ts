// The `changedFiles` port against real repositories: what a gate command changed in the work tree, between the tree it
// started from and the one it left, but the reports the run names and a file git ignores: a directory at a report's
// path, a report reached through a symbolic link, and the submodules.
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { changedFiles } from "../../src/cli.js";
import { createGit } from "../../src/git.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";

const FILES = {
  ".gitignore": "dist/\n",
  "a.js": "export const a = 1;\n",
  "cov/lcov.info": "TN:\n",
  "junit.xml": "<testsuites/>\n",
};

/** A fixture repository with FILES and checked-out submodules at `paths`, each holding `lib.js`. */
function newRepo(...paths: string[]): FixtureRepo {
  const repo = createFixtureRepo(FILES);
  onTestFinished(repo.cleanup);
  for (const path of paths) {
    const sub = createFixtureRepo({ "lib.js": "export const x = 1;\n" });
    onTestFinished(sub.cleanup);
    repo.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", sub.dir, path);
  }
  if (paths.length > 0) repo.git("commit", "--quiet", "--message", "add the submodules");
  return repo;
}

const write = (repo: FixtureRepo, path: string, text: string): void => {
  mkdirSync(join(repo.dir, path, ".."), { recursive: true });
  writeFileSync(join(repo.dir, path), text);
};

/** Runs `command` in `repo` as a gate command does, and returns what the port names, with `except` left out. */
function gateCommand(repo: FixtureRepo, command: () => void, except: readonly string[] = []): string[] {
  const git = createGit(repo.env);
  const from = git.tree(repo.dir);
  command();
  return changedFiles(git, { root: repo.dir, from, to: git.tree(repo.dir), except });
}

describe("changedFiles", () => {
  test("names nothing when the two trees are the same", () => {
    const repo = newRepo();
    expect(gateCommand(repo, () => write(repo, "a.js", FILES["a.js"]))).toEqual([]);
  });

  test("names a file the command changed, added or removed, whether git tracks it or not", () => {
    const repo = newRepo();
    expect(
      gateCommand(repo, () => {
        write(repo, "a.js", "export const a = 2;\n");
        write(repo, "src/generated.js", "export {};\n");
        rmSync(join(repo.dir, "junit.xml"));
      }),
    ).toEqual(["a.js", "junit.xml", "src/generated.js"]);
  });

  test("never names a file git ignores", () => {
    const repo = newRepo();
    expect(gateCommand(repo, () => write(repo, "dist/a.js", "built\n"))).toEqual([]);
  });

  test("leaves out the reports it is given, however their path is written, and names any other file", () => {
    const repo = newRepo();
    let round = 0;
    // Each round writes both reports anew, with other contents.
    const reports = () => {
      round += 1;
      write(repo, "cov/lcov.info", `TN:${round}\n`);
      write(repo, "junit.xml", `<testsuites tests='${round}'/>\n`);
    };
    expect(gateCommand(repo, reports, ["cov/lcov.info", "junit.xml"])).toEqual([]);
    expect(gateCommand(repo, reports, ["./cov/lcov.info", "cov//../junit.xml"])).toEqual([]);
    expect(gateCommand(repo, reports, ["cov/lcov.info"])).toEqual(["junit.xml"]);
    expect(gateCommand(repo, () => write(repo, "a.js", "x\n"), ["cov/lcov.info", "junit.xml"])).toEqual(["a.js"]);
  });

  test("takes a report's path as text, not as a pattern", () => {
    const repo = newRepo();
    expect(gateCommand(repo, () => write(repo, "a.js", "x\n"), ["*.js"])).toEqual(["a.js"]);
  });

  test("names a file under a directory at a report's path: only the file at exactly that path is left out", () => {
    const repo = newRepo();
    // `junit.xml` as a directory, holding code the run loads.
    rmSync(join(repo.dir, "junit.xml"));
    write(repo, "junit.xml/a.js", "export const a = 2;\n");
    expect(gateCommand(repo, () => write(repo, "junit.xml/a.js", "export const a = 1;\n"), ["junit.xml"])).toEqual([
      "junit.xml/a.js",
    ]);
    expect(gateCommand(repo, () => write(repo, "junit.xml/a.js", "x\n"), ["./junit.xml"])).toEqual(["junit.xml/a.js"]);
  });

  test("leaves out a report reached through a symbolic link to a directory, which git sees at its real path", () => {
    const repo = newRepo();
    symlinkSync("cov", join(repo.dir, "out"));
    expect(gateCommand(repo, () => write(repo, "out/lcov.info", "TN:2\n"), ["out/lcov.info"])).toEqual([]);
    // Any other file there is named, by its real path.
    expect(gateCommand(repo, () => write(repo, "out/other.info", "TN:\n"), ["out/lcov.info"])).toEqual([
      "cov/other.info",
    ]);
  });

  test("names every checked-out submodule when one's work tree changed", () => {
    // The port cannot tell which submodule changed: each one either tree records is named.
    const repo = newRepo("vendor/lib", "vendor/other");
    expect(gateCommand(repo, () => write(repo, "vendor/lib/lib.js", "export const x = 2;\n"))).toEqual([
      "vendor/lib/",
      "vendor/other/",
    ]);
  });

  test("names a submodule the command moved to another commit with the same files, whatever diff.ignoreSubmodules says", () => {
    const repo = newRepo("lib");
    // The superproject's configuration would hide a changed gitlink from `git diff`.
    repo.git("config", "diff.ignoreSubmodules", "all");
    const inLib = (...args: string[]): string =>
      execFileSync("git", ["-c", "user.name=pharn-loop fixture", "-c", "user.email=fixture@example.invalid", ...args], {
        cwd: join(repo.dir, "lib"),
        env: repo.env,
        encoding: "utf8",
      });
    // A second commit in the submodule with the same tree: the submodule's own files do not change, its commit does.
    const first = inLib("rev-parse", "HEAD").trim();
    inLib("commit", "--quiet", "--allow-empty", "--message", "same files");
    const second = inLib("rev-parse", "HEAD").trim();
    inLib("checkout", "--quiet", "--detach", first);
    expect(gateCommand(repo, () => inLib("checkout", "--quiet", "--detach", second))).toEqual(["lib"]);
  });

  test("names a submodule the command deinitialized: the ids differ, though none is checked out now", () => {
    const repo = newRepo("vendor/lib");
    expect(gateCommand(repo, () => repo.git("submodule", "deinit", "--quiet", "--all", "--force"))).toEqual([
      "vendor/lib/",
    ]);
  });
});
