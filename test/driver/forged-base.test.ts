// `run` reads the base from a copy of its trees that git wrote from their content (CORE-1535), by the command line in the
// test process: what it does when the repository holds another tree under an id of the base's, and that it starts from
// every repository it started from before.
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { EXIT_OK, EXIT_STOPPED, EXIT_USAGE } from "../../src/cli.js";
import { CONFIG_PATH } from "../../src/config.js";
import { driverRepo, runCli, WRITES_COVERAGE, WRITES_FEATURE } from "../support/driver-harness.js";
import type { FixtureRepo } from "../support/fixture-repo.js";
import { forgeObject, forgeTree } from "../support/forged-tree.js";

const CONFIG = '{ "testFirst": "never" }\n';
const ARGV = ["run", "Make the feature", "--agent-command", WRITES_FEATURE, "--gate", WRITES_COVERAGE];

function newRepo(): FixtureRepo {
  const repo = driverRepo({ [CONFIG_PATH]: CONFIG, "src/deep/a.txt": "a\n" });
  onTestFinished(repo.cleanup);
  return repo;
}

/** Removes the loose object `id` of `repo`. */
function gone(repo: FixtureRepo, id: string): void {
  rmSync(join(repo.dir, ".git/objects", id.slice(0, 2), id.slice(2)));
}

/** The temporary directory of this process, a new one of the test's own beside `repo`. */
function ownTemporary(repo: FixtureRepo): string {
  const dir = join(repo.stateHome, "tmp");
  mkdirSync(dir);
  vi.stubEnv("TMPDIR", dir);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  return dir;
}

test("a base with a tree whose content is not its id's is refused, naming it, and nothing is made", async () => {
  const repo = newRepo();
  const temporary = ownTemporary(repo);
  const id = forgeTree(repo, ".pharn", { "loop.json": { content: '{ "maxIter": 2, "testFirst": "never" }\n' } });
  const base = repo.git("rev-parse", "HEAD").trim();

  expect(await runCli(ARGV, repo)).toEqual({
    code: EXIT_STOPPED,
    stdout: "",
    stderr:
      `pharn-loop: cannot start from the base ${base}: git's objects ${id} do not hold what their ids name; an agent ` +
      "turn of an earlier run can leave a repository so, and nothing here repairs it: run in a new clone from the " +
      "remote, and commit again there what the remote does not hold\n",
  });

  expect(existsSync(join(repo.dir, ".git/pharn-loop"))).toBe(false);
  expect(repo.git("worktree", "list").trim().split("\n")).toHaveLength(1);
  expect(repo.git("branch", "--list", "pharn-loop/*")).toBe("");
  expect(readdirSync(temporary)).toEqual([]);
});

test("a base with a file of which the repository holds another content beside the true one is refused, and nothing is made (CORE-1611)", async () => {
  const repo = newRepo();
  const temporary = ownTemporary(repo);
  // git reads the packed one: a run would check the base out, pay its turns and stop at the end.
  repo.git("repack", "--quiet", "-a", "-d");
  const id = repo.git("rev-parse", "HEAD:src/deep/a.txt").trim();
  forgeObject(repo, id, "b\n");
  const base = repo.git("rev-parse", "HEAD").trim();

  const ran = await runCli(ARGV, repo);

  expect(ran).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
  expect(ran.stderr).toContain(
    `cannot start from the base ${base}: git's objects ${id} do not hold what their ids name; an agent turn of an earlier`,
  );
  expect(existsSync(join(repo.dir, ".git/pharn-loop"))).toBe(false);
  expect(repo.git("worktree", "list").trim().split("\n")).toHaveLength(1);
  expect(repo.git("branch", "--list", "pharn-loop/*")).toBe("");
  expect(readdirSync(temporary)).toEqual([]);
});

test("a file the setup command reaches whose content is not its id's is refused too, saying what to do", async () => {
  const repo = newRepo();
  const id = repo.git("rev-parse", "HEAD:src/deep/a.txt").trim();
  forgeObject(repo, id, "b\n");
  const ran = await runCli([...ARGV, "--setup", "cat src/deep/a.txt"], repo);
  expect(ran).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
  expect(ran.stderr).toContain(`git's object ${id} does not hold what its id names; an agent turn of an earlier run`);
  expect(ran.stderr).toContain(
    "run in a new clone from the remote, and commit again there what the remote does not hold\n",
  );
});

test.each<[string, string, (repo: FixtureRepo, id: string) => void]>([
  ["a directory's tree git cannot read", "HEAD:src", (repo, id) => forgeObject(repo, id, "garbage", "tree")],
  ["a directory's tree that is gone", "HEAD:src", gone],
  ["the commit HEAD names, gone", "HEAD", gone],
])("a base with %s is refused with what to do", async (_, name, damage) => {
  const repo = newRepo();
  damage(repo, repo.git("rev-parse", name).trim());
  const ran = await runCli(ARGV, repo);
  expect(ran).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
  expect(ran.stderr).toMatch(/^pharn-loop: .*; when an object of the base is lost or damaged, .* new clone/);
});

test("no copy of the base is there while `run -` waits for the task, for Ctrl-C to leave behind", async () => {
  const repo = newRepo();
  const temporary = ownTemporary(repo);
  let whileWaiting: string[] | undefined;
  const stdin = {
    async *[Symbol.asyncIterator]() {
      whileWaiting = readdirSync(temporary);
      yield Buffer.from("\n");
    },
  };
  expect((await runCli(["run", "-", ...ARGV.slice(2)], repo, undefined, undefined, stdin)).code).toBe(EXIT_USAGE);
  expect(whileWaiting).toEqual([]);
  expect(readdirSync(temporary)).toEqual([]);
});

test.each<[string, (repo: FixtureRepo, dir: string) => void]>([
  [
    "a clone made with --filter=tree:0, which holds no tree but the checkout's",
    (repo, dir) => {
      repo.git("config", "uploadpack.allowFilter", "true");
      repo.git("config", "uploadpack.allowAnySHA1InWant", "true");
      repo.git("clone", "--quiet", "--filter=tree:0", "--no-checkout", `file://${repo.dir}`, dir);
    },
  ],
  [
    "a clone that borrows its objects through alternates",
    (repo, dir) => repo.git("clone", "--quiet", "--shared", repo.dir, dir),
  ],
  ["a linked worktree", (repo, dir) => repo.git("worktree", "add", "--quiet", dir)],
])("a run starts from %s", async (_, make) => {
  const repo = newRepo();
  const temporary = ownTemporary(repo);
  const dir = join(repo.stateHome, "checkout");
  make(repo, dir);
  repo.git("-C", dir, "config", "user.name", "pharn-loop fixture");
  repo.git("-C", dir, "config", "user.email", "fixture@example.invalid");

  const ran = await runCli(ARGV, { ...repo, dir });

  expect(ran.code, ran.stderr).toBe(EXIT_OK);
  expect(readdirSync(temporary).filter((name) => name.startsWith("pharn-loop-objects-"))).toEqual([]);
});
