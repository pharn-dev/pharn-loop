// The `nonTestFiles` port against real repositories: what a test turn changed that is not a test, from the tree before
// the turn, inside a checked-out submodule, and in pharn-guard's configuration.
import { execFileSync } from "node:child_process";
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
async function testTurn(repo: FixtureRepo, before: () => void, turn: () => void): Promise<string[]> {
  const git = createGit(repo.env);
  const base = git.head(repo.dir);
  before();
  const from = git.tree(repo.dir);
  turn();
  await git.commitAll(repo.dir, "test turn");
  return nonTestFiles(git, { root: repo.dir, base, from, to: git.tree(repo.dir), commit: git.head(repo.dir) });
}

const write = (repo: FixtureRepo, path: string, text: string): void => {
  mkdirSync(join(repo.dir, path, ".."), { recursive: true });
  writeFileSync(join(repo.dir, path), text);
};

describe("nonTestFiles", () => {
  test("names what the turn changed that is not a test, and not what the work tree held before it", async () => {
    const repo = withSubmodules();
    const named = await testTurn(
      repo,
      () => write(repo, "junit.xml", "<testsuites/>\n"),
      () => {
        write(repo, "test/app.test.js", "test\n");
        write(repo, "src/app.js", "export const app = 1;\n");
      },
    );
    expect(named).toEqual(["src/app.js"]);
  });

  test("names every checked-out submodule when one's files changed: no commit holds them, even a test there", async () => {
    // The port cannot tell which submodule changed: each checked-out one is named.
    const repo = withSubmodules("vendor/lib", "test/support");
    expect(
      await testTurn(
        repo,
        () => {},
        () => write(repo, "vendor/lib/lib.js", "export const x = 2;\n"),
      ),
    ).toEqual(["test/support/", "vendor/lib/"]);
    const tests = withSubmodules("test/support");
    expect(
      await testTurn(
        tests,
        () => {},
        () => write(tests, "test/support/lib.test.js", "test\n"),
      ),
    ).toEqual(["test/support/"]);
  });

  test("names a submodule the turn moved to another commit with the same files, whatever git is told to ignore", async () => {
    const repo = withSubmodules("lib");
    // The superproject's configuration would hide a changed gitlink from `git diff`, and .gitmodules from `git add`.
    repo.git("config", "diff.ignoreSubmodules", "all");
    repo.git("config", "-f", ".gitmodules", "submodule.lib.ignore", "all");
    repo.git("commit", "--quiet", "--all", "--message", "ignore lib");
    const inLib = (...args: string[]): string =>
      execFileSync("git", ["-c", "user.name=pharn-loop fixture", "-c", "user.email=fixture@example.invalid", ...args], {
        cwd: join(repo.dir, "lib"),
        env: repo.env,
        encoding: "utf8",
      });
    // A second commit in the submodule with the same tree: the submodule's own files do not change, its commit does.
    expect(
      await testTurn(
        repo,
        () => {},
        () => inLib("commit", "--quiet", "--allow-empty", "--message", "same files"),
      ),
    ).toEqual(["lib"]);
  });

  test("names pharn-guard's configuration when the turn's commit holds another than the base, whoever changed it", async () => {
    const repo = withSubmodules();
    const named = await testTurn(
      repo,
      () => write(repo, ".pharn/ci.yml", "test_integrity:\n  mode: warn\n"),
      () => write(repo, "test/app.test.js", "test\n"),
    );
    expect(named).toEqual([".pharn/ci.yml"]);
  });
});

// CORE-1270: a submodule recorded at `sub-café` with its é written in Latin-1, the byte 0xE9, which is not UTF-8. The two
// ids differ in their submodule part only, so the port names each submodule that is checked out.
describe("nonTestFiles, with a submodule at a path that is not UTF-8", () => {
  const NAME = Buffer.from("sub-café", "latin1");

  /** A fixture repository whose HEAD records a submodule at NAME, held in the index only, and the port's answer. */
  function recorded(): { repo: FixtureRepo; named: () => string[] } {
    const repo = withSubmodules();
    const git = createGit(repo.env);
    const entry = Buffer.concat([Buffer.from(`160000 ${git.head(repo.dir)}\t`), NAME, Buffer.from("\n")]);
    execFileSync("git", ["update-index", "--add", "--index-info"], { cwd: repo.dir, env: repo.env, input: entry });
    repo.git("commit", "--quiet", "--message", "a submodule at a Latin-1 path");
    const commit = git.head(repo.dir);
    const tree = repo.git("rev-parse", "HEAD^{tree}").trim();
    const request = { root: repo.dir, base: commit, from: `${tree}+before`, to: `${tree}+after`, commit };
    return { repo, named: () => nonTestFiles(git, request) };
  }

  test("does not take a directory named with U+FFFD in place of its byte for it", () => {
    const { repo, named } = recorded();
    // The name the path had when it was decoded: a repository there is not the submodule.
    mkdirSync(join(repo.dir, "sub-caf\ufffd", ".git"), { recursive: true });
    expect(named()).toEqual([]);
  });

  // Linux takes the name on disk; macOS refuses it.
  test.runIf(process.platform === "linux")("names it when it is checked out", () => {
    const { repo, named } = recorded();
    mkdirSync(Buffer.concat([Buffer.from(`${repo.dir}/`), NAME, Buffer.from("/.git")]), { recursive: true });
    expect(named()).toEqual(["sub-caf\udce9/"]);
  });
});
