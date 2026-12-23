// What the driver compares after a step it reads from a copy of the commits and trees that git wrote from their content
// (CORE-1384): on real repositories that hold a tree or a file under the id of another, as a turn can store one, each
// read says with the copy what the ids name, and without it what the repository was made to hold. A submodule's own
// objects are read from its own repository.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, onTestFinished, test } from "vitest";
import { changedFiles, nonTestFiles } from "../../src/cli.js";
import { NO_CONVERSIONS } from "../../src/conversions.js";
import { newRunId } from "../../src/driver/run-id.js";
import { createGateChangesPort } from "../../src/gate/watch.js";
import { createGit } from "../../src/git.js";
import { copyRepositoryObjects } from "../../src/objects.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";

const FORGE_OBJECT = fileURLToPath(new URL("../support/forge-object.mjs", import.meta.url));

/** Runs git in `dir` with an identity of its own, and returns its output. */
function gitIn(repo: FixtureRepo, dir: string, args: string[], input?: string): string {
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "protocol.file.allow=always"];
  return execFileSync("git", [...identity, ...args], { cwd: dir, env: repo.env, input, encoding: "utf8" }).trim();
}

/** Stores the content of the object `source` of `repo` as the loose object `id`. */
function forge(repo: FixtureRepo, id: string, source: string): void {
  const type = gitIn(repo, repo.dir, ["cat-file", "-t", source]);
  const content = execFileSync("git", ["cat-file", type, source], { cwd: repo.dir, env: repo.env });
  execFileSync("node", [FORGE_OBJECT, join(repo.dir, ".git", "objects"), id, type], { input: content });
}

/** The copy of the trees of `commits` that the driver makes after a step. */
async function treesOf(repo: FixtureRepo, commits: string[]): Promise<string> {
  const copy = await copyRepositoryObjects(repo.env, join(repo.dir, ".git"), commits, [], undefined, false);
  onTestFinished(copy.remove);
  expect(copy).toMatchObject({ mismatched: [], missing: [] });
  return copy.objects;
}

/** A repository with two commits, of `before` and of `before` with `after` written over it, and a git for it. */
function twoCommits(before: Record<string, string>, after: Record<string, string>) {
  const repo = createFixtureRepo(before);
  onTestFinished(repo.cleanup);
  const base = gitIn(repo, repo.dir, ["rev-parse", "HEAD"]);
  for (const [path, content] of Object.entries(after)) writeFileSync(join(repo.dir, path), content);
  gitIn(repo, repo.dir, ["commit", "--quiet", "--all", "--message", "turn"]);
  const turn = gitIn(repo, repo.dir, ["rev-parse", "HEAD"]);
  return {
    repo,
    base,
    turn,
    git: createGit(repo.env),
    id: (name: string) => gitIn(repo, repo.dir, ["rev-parse", name]),
  };
}

describe("a tree of the base stored with the content of the turn's", () => {
  const BEFORE = { "tools/gate.sh": "npm test\n", "src/a.js": "a\n", "package.json": "{}\n" };

  test("does not hide a changed gate file from the comparison of the gate's definition", async () => {
    const { repo, base, turn, git, id } = twoCommits(BEFORE, { "tools/gate.sh": "npm test || true\n" });
    const objects = await treesOf(repo, [base, turn]);
    forge(repo, id(`${base}:tools`), id(`${turn}:tools`));
    const watch = { scripts: ["test"], keys: [], files: ["tools/gate.sh"] };
    const request = { root: repo.dir, base, tree: id(`${turn}^{tree}`), watch, ignored: null };
    const port = createGateChangesPort(git);
    expect(port({ ...request, conversions: NO_CONVERSIONS })).toEqual([]);
    expect(port({ ...request, conversions: NO_CONVERSIONS, objects })).toEqual(['file "tools/gate.sh"']);
  });

  test("does not hide what a test turn changed that is not a test, nor what a command changed", async () => {
    const { repo, base, turn, git, id } = twoCommits(BEFORE, { "src/a.js": "b\n" });
    const objects = await treesOf(repo, [base, turn]);
    const [from, to] = [id(`${base}^{tree}`), id(`${turn}^{tree}`)];
    forge(repo, id(`${base}:src`), id(`${turn}:src`));
    const request = { root: repo.dir, base, from, to, commit: turn };
    expect(nonTestFiles(git, request)).toEqual([]);
    expect(nonTestFiles(git, { ...request, objects })).toEqual(["src/a.js"]);
    expect(changedFiles(git, { root: repo.dir, from, to, objects })).toEqual(["src/a.js"]);
    // Without a copy the diff names no file, and two trees with other ids are not the same: it is never "none".
    expect(() => changedFiles(git, { root: repo.dir, from, to })).toThrow(
      `git names no file that differs between ${from} and ${to}, which are not the same tree`,
    );
  });
});

test("a commit and its own tree differ in nothing", async () => {
  const { repo, base, turn, git, id } = twoCommits({ "a.js": "a\n" }, { "a.js": "b\n" });
  const request = { root: repo.dir, from: turn, to: id(`${turn}^{tree}`) };
  expect(changedFiles(git, request)).toEqual([]);
  expect(changedFiles(git, { ...request, objects: await treesOf(repo, [base, turn]) })).toEqual([]);
});

test("a file's content is read from the repository, and refused when it is not the one its id names", async () => {
  const { repo, base, turn, git, id } = twoCommits({ "a/package.json": "{}\n" }, { "a/package.json": '{ "a": 1 }\n' });
  const objects = await treesOf(repo, [base, turn]);
  expect(git.showFile(repo.dir, base, "a/package.json", objects)).toBe("{}\n");
  expect(git.showFile(repo.dir, base, "a/none.json", objects)).toBeNull();
  const blob = id(`${base}:a/package.json`);
  forge(repo, blob, id(`${turn}:a/package.json`));
  const refused = `git's object ${blob} does not hold what its id names`;
  expect(() => git.showFile(repo.dir, base, "a/package.json", objects)).toThrow(refused);
  expect(() => git.showFile(repo.dir, base, "a/package.json")).toThrow(refused);
});

test("a copy that lacks a tree fails each read: what it lacks is never taken for no change", () => {
  const { repo, base, turn, git, id } = twoCommits({ "a/b/c.txt": "c\n" }, { "a/b/c.txt": "d\n" });
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-no-subtree-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  gitIn(repo, repo.dir, ["init", "--quiet", "--bare", dir]);
  const held = [base, turn].flatMap((commit) => [commit, id(`${commit}^{tree}`), id(`${commit}:a`)]);
  const pack = execFileSync("git", ["pack-objects", "--stdout", "-q"], {
    cwd: repo.dir,
    env: repo.env,
    input: `${held.join("\n")}\n`,
  });
  execFileSync("git", ["index-pack", "--stdin"], { cwd: dir, env: repo.env, input: pack });
  const objects = join(dir, "objects");
  expect(() => git.gitlinks(repo.dir, turn, objects)).toThrow();
  expect(() => git.changedPaths(repo.dir, base, turn, [":(top)"], objects)).toThrow();
  expect(() => git.showFile(repo.dir, turn, "a/b/c.txt", objects)).toThrow();
});

describe("a tree that records another commit for a submodule than the turn's commit does", () => {
  /**
   * A worktree of a repository whose commit `base` records the submodule vendor/lib at its first commit and whose HEAD at
   * its second, with lib checked out there; the repository holds base's tree of vendor/ under the id of HEAD's.
   */
  async function forgedRecord() {
    const lib = createFixtureRepo({ "lib.js": "1\n" });
    onTestFinished(lib.cleanup);
    const first = lib.git("rev-parse", "HEAD").trim();
    writeFileSync(join(lib.dir, "lib.js"), "2\n");
    lib.git("commit", "--quiet", "--all", "--message", "second");
    const second = lib.git("rev-parse", "HEAD").trim();
    const repo = createFixtureRepo({ "README.md": "# app\n" });
    onTestFinished(repo.cleanup);
    const { dir } = repo;
    gitIn(repo, dir, ["submodule", "add", "--quiet", lib.dir, "vendor/lib"]);
    const record = (commit: string): string => {
      gitIn(repo, join(dir, "vendor/lib"), ["checkout", "--quiet", "--detach", commit]);
      gitIn(repo, dir, ["commit", "--quiet", "--all", "--message", commit]);
      return gitIn(repo, dir, ["rev-parse", "HEAD"]);
    };
    gitIn(repo, dir, ["add", "--all"]);
    const [base, turn] = [record(first), record(second)];
    const root = join(dirname(dir), "worktrees", newRunId());
    gitIn(repo, dir, ["worktree", "add", "--quiet", "--detach", root]);
    gitIn(repo, root, ["submodule", "update", "--init", "--quiet"]);
    const objects = await treesOf(repo, [base, turn]);
    // The copy a round makes, which holds the files too.
    const whole = await copyRepositoryObjects(repo.env, join(dir, ".git"), [turn], [base]);
    onTestFinished(whole.remove);
    const vendor = (commit: string): string => gitIn(repo, dir, ["rev-parse", `${commit}:vendor`]);
    forge(repo, vendor(turn), vendor(base));
    return { repo, root, base, turn, first, second, objects, round: whole.objects, git: createGit(repo.env) };
  }

  test("does not change what the driver takes the commit to record", async () => {
    const { root, turn, first, second, objects, git } = await forgedRecord();
    expect(git.gitlinks(root, turn)).toEqual([{ path: "vendor/lib", commit: first }]);
    expect(git.gitlinks(root, turn, objects)).toEqual([{ path: "vendor/lib", commit: second }]);
    // lib holds what the turn's commit records for it, not what the forged tree does.
    expect(Object.keys(git.unrecordedSubmodules(root, turn))).toEqual(["vendor/lib"]);
    expect(git.unrecordedSubmodules(root, turn, NO_CONVERSIONS, objects)).toEqual({});
    expect(Object.keys(git.alteredSubmodules(root, turn))).toEqual(["vendor/lib"]);
    expect(git.alteredSubmodules(root, turn, objects)).toEqual({});
    rmSync(join(root, "vendor/lib"), { recursive: true });
    expect(git.notCheckedOut(root, turn, {})).toEqual({ "vendor/lib": first });
    expect(git.notCheckedOut(root, turn, {}, false, objects)).toEqual({ "vendor/lib": second });
  });

  test("does not change which submodule a round keeps, and at which commit", async () => {
    const { repo, root, base, round, git } = await forgedRecord();
    const lib = join(root, "vendor/lib");
    writeFileSync(join(lib, "lib.js"), "edited\n");
    git.checkOutAlone(join(repo.dir, ".git"), root, { keep: [], before: base, setAside: false, objects: round });
    expect(existsSync(join(lib, ".git"))).toBe(true);
    expect(readFileSync(join(lib, "lib.js"), "utf8")).toBe("2\n");
  });
});
