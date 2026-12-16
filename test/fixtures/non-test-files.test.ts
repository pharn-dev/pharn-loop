// The `nonTestFiles` port against real repositories: what a test turn changed that is not a test, from the tree before
// the turn, inside a checked-out submodule, and in pharn-guard's configuration.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { nonTestFiles } from "../../src/cli.js";
import { createGit } from "../../src/git.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";

/** A fixture repository whose submodules at `paths`, each holding `lib.js`, are checked out and committed. */
function withSubmodules(...paths: string[]): FixtureRepo {
  const repo = createFixtureRepo({ "README.md": "# app\n", "src/app.js": "export {};\n" });
  onTestFinished(repo.cleanup);
  for (const path of paths) {
    const sub = createFixtureRepo({ "lib.js": "export const x = 1;\n" });
    onTestFinished(sub.cleanup);
    repo.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", sub.dir, path);
  }
  if (paths.length > 0) repo.git("commit", "--quiet", "--message", "add the submodules");
  return repo;
}

/** Runs `turn` in `repo` as a test turn does, commits it, and returns what the port names. */
function testTurn(repo: FixtureRepo, before: () => void, turn: () => void): string[] {
  const git = createGit(repo.env);
  const base = git.head(repo.dir);
  before();
  const from = git.tree(repo.dir);
  turn();
  git.commitAll(repo.dir, "test turn");
  return nonTestFiles(git, { root: repo.dir, base, from, to: git.tree(repo.dir), commit: git.head(repo.dir) });
}

const write = (repo: FixtureRepo, path: string, text: string): void => {
  mkdirSync(join(repo.dir, path, ".."), { recursive: true });
  writeFileSync(join(repo.dir, path), text);
};

describe("nonTestFiles", () => {
  test("names what the turn changed that is not a test, and not what the work tree held before it", () => {
    const repo = withSubmodules();
    const named = testTurn(
      repo,
      () => write(repo, "junit.xml", "<testsuites/>\n"),
      () => {
        write(repo, "test/app.test.js", "test\n");
        write(repo, "src/app.js", "export const app = 1;\n");
      },
    );
    expect(named).toEqual(["src/app.js"]);
  });

  test("names a checked-out submodule whose files changed, which no commit holds, unless it is under a test directory", () => {
    // The port cannot tell which submodule changed: each checked-out one that is not under a test directory is named.
    const repo = withSubmodules("vendor/lib", "test/support");
    expect(
      testTurn(
        repo,
        () => {},
        () => write(repo, "vendor/lib/lib.js", "export const x = 2;\n"),
      ),
    ).toEqual(["vendor/lib/"]);
    const tests = withSubmodules("test/support");
    expect(
      testTurn(
        tests,
        () => {},
        () => write(tests, "test/support/lib.js", "export const x = 2;\n"),
      ),
    ).toEqual([]);
  });

  test("names pharn-guard's configuration when the turn's commit holds another than the base, whoever changed it", () => {
    const repo = withSubmodules();
    const named = testTurn(
      repo,
      () => write(repo, ".pharn/ci.yml", "test_integrity:\n  mode: warn\n"),
      () => write(repo, "test/app.test.js", "test\n"),
    );
    expect(named).toEqual([".pharn/ci.yml"]);
  });
});
