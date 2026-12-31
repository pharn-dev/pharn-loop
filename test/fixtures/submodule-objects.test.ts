// What the driver reads of a submodule's own objects, once an agent turn may have stored one there under another's id, it
// reads from a copy that git wrote from their content (CORE-1383): on real repositories, each read with the copy says
// what the ids name, or stops at the object that does not hold it.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, onTestFinished, test } from "vitest";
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

/** A run's worktree whose submodule `lib`, with its own submodule `deps/vendor`, holds `files` and is checked out. */
function withLib(files: Record<string, string> = { "lib.js": "1\n", "src/a.js": "a\n" }) {
  const vendor = createFixtureRepo({ "v.js": "1\n" });
  onTestFinished(vendor.cleanup);
  const origin = createFixtureRepo(files);
  onTestFinished(origin.cleanup);
  gitIn(origin, origin.dir, ["submodule", "add", "--quiet", vendor.dir, "deps/vendor"]);
  gitIn(origin, origin.dir, ["commit", "--quiet", "--message", "add vendor"]);
  const repo = createFixtureRepo({ "README.md": "# app\n" });
  onTestFinished(repo.cleanup);
  gitIn(repo, repo.dir, ["submodule", "add", "--quiet", origin.dir, "lib"]);
  gitIn(repo, repo.dir, ["commit", "--quiet", "--message", "add lib"]);
  const base = gitIn(repo, repo.dir, ["rev-parse", "HEAD"]);
  const root = join(dirname(repo.dir), "worktrees", newRunId());
  gitIn(repo, repo.dir, ["worktree", "add", "--quiet", "--detach", root]);
  gitIn(repo, root, ["submodule", "update", "--init", "--quiet", "--recursive"]);
  const lib = join(root, "lib");
  const inLib = (...args: string[]): string => gitIn(repo, lib, args);
  const store = join(inLib("rev-parse", "--absolute-git-dir"), "objects");
  return {
    repo,
    root,
    lib,
    base,
    inLib,
    store,
    git: createGit(repo.env),
    /** The id of the file `content`, stored in lib's repository. */
    add: (content: string): string => gitIn(repo, lib, ["hash-object", "-w", "--stdin"], content),
    /** Stores the content of the object `source` of lib's repository as the loose object `id` there. */
    forge: (id: string, source: string): void => {
      const type = inLib("cat-file", "-t", source);
      const input = execFileSync("git", ["cat-file", type, source], { cwd: lib, env: repo.env });
      execFileSync("node", [FORGE_OBJECT, store, id, type], { input });
    },
    /** Commits everything in lib and lib in the worktree, and returns the worktree's commit. */
    move: (): string => {
      inLib("add", "--all");
      inLib("commit", "--quiet", "--message", "move");
      gitIn(repo, root, ["commit", "--quiet", "--all", "--message", "turn"]);
      return gitIn(repo, root, ["rev-parse", "HEAD"]);
    },
    /** The copy of `commits` and `trees` of the project that the driver makes, with their files for a round's. */
    copy: async (commits: string[], trees: string[] = [], blobs = false): Promise<string> => {
      const made = await copyRepositoryObjects(repo.env, join(repo.dir, ".git"), commits, trees, undefined, blobs);
      onTestFinished(made.remove);
      expect(made).toMatchObject({ mismatched: [], missing: [] });
      return made.objects;
    },
  };
}

/** What a read says of `id`, stored in lib's repository with a content that is not its own. */
const notIts = (id: string, lib: string): string =>
  `git's objects ${id} do not hold what their ids name, in the repository of the submodule checked out at ${JSON.stringify(lib)}`;

describe("a file of a submodule with another stored under its id", () => {
  test("is found by the comparison after a setup command, though git writes the same bytes from that object", async () => {
    const { root, lib, base, inLib, add, forge, git, copy } = withLib();
    const objects = await copy([base]);
    expect(git.alteredSubmodules(root, base, objects)).toEqual({});
    const id = inLib("rev-parse", "HEAD:lib.js");
    forge(id, add("2\n"));
    rmSync(join(lib, "lib.js"));
    inLib("checkout", "--", "lib.js");
    expect(readFileSync(join(lib, "lib.js"), "utf8")).toBe("2\n");
    expect(git.alteredSubmodules(root, base)).toEqual({});
    expect(() => git.alteredSubmodules(root, base, objects)).toThrow(notIts(id, lib));
  });

  test("is found when the true one is there too, in a pack", async () => {
    const { root, lib, base, inLib, add, forge, git, copy } = withLib();
    const objects = await copy([base]);
    inLib("repack", "-adq");
    forge(inLib("rev-parse", "HEAD:lib.js"), add("2\n"));
    writeFileSync(join(lib, "lib.js"), "2\n");
    // Which copy pack-objects reads depends on git's version: the stop names the object, or the submodule is named.
    let named: string[];
    try {
      named = Object.keys(git.alteredSubmodules(root, base, objects));
    } catch (error) {
      named = [String(error)];
    }
    expect(named).toHaveLength(1);
    expect(named[0]).toMatch(/^lib$|do not hold what their ids name/);
  });

  test("is not what a round writes in a submodule the run moved, which stops before the work tree is emptied", async () => {
    const { repo, root, lib, base, inLib, add, forge, move, git, copy } = withLib();
    writeFileSync(join(lib, "lib.js"), "2\n");
    const turn = move();
    const objects = await copy([turn], [base], true);
    const id = inLib("rev-parse", "HEAD:lib.js");
    const request = { keep: [], before: base, setAside: false, objects };
    git.checkOutAlone(join(repo.dir, ".git"), root, request);
    expect(readFileSync(join(lib, "lib.js"), "utf8")).toBe("2\n");
    forge(id, add("3\n"));
    // The copy that is there holds what the id names, and the round writes that.
    git.checkOutAlone(join(repo.dir, ".git"), root, request);
    expect(readFileSync(join(lib, "lib.js"), "utf8")).toBe("2\n");
    writeFileSync(join(root, "left.txt"), "left\n");
    const again = { ...request, objects: await copy([turn], [base], true) };
    expect(() => git.checkOutAlone(join(repo.dir, ".git"), root, again)).toThrow(notIts(id, lib));
    expect(existsSync(join(root, "left.txt"))).toBe(true);
  });

  test("is not what a round writes in a submodule inside another, which the run moved with it", async () => {
    const { repo, root, lib, base, inLib, move, git, copy } = withLib();
    const vendor = join(lib, "deps/vendor");
    const inVendor = (args: string[], input?: string): string => gitIn(repo, vendor, args, input);
    writeFileSync(join(vendor, "v.js"), "2\n");
    inVendor(["commit", "--quiet", "--all", "--message", "move"]);
    const turn = move();
    expect(inLib("rev-parse", "HEAD:deps/vendor")).toBe(inVendor(["rev-parse", "HEAD"]));
    const request = { keep: [], before: base, setAside: false };
    const commonDir = join(repo.dir, ".git");
    git.checkOutAlone(commonDir, root, { ...request, objects: await copy([turn], [base], true) });
    expect(readFileSync(join(vendor, "v.js"), "utf8")).toBe("2\n");
    const id = inVendor(["rev-parse", "HEAD:v.js"]);
    const input = Buffer.from("3\n");
    execFileSync("node", [FORGE_OBJECT, join(inVendor(["rev-parse", "--absolute-git-dir"]), "objects"), id, "blob"], {
      input,
    });
    const objects = await copy([turn], [base], true);
    expect(() => git.checkOutAlone(commonDir, root, { ...request, objects })).toThrow(notIts(id, vendor));
  });
});

describe("a tree of a submodule with another stored under its id", () => {
  test("does not hide a gate file the turn changed in the submodule", async () => {
    const { root, lib, base, inLib, forge, move, git, copy } = withLib({ "tools/gate.sh": "npm test\n" });
    const was = inLib("rev-parse", "HEAD:tools");
    writeFileSync(join(lib, "tools/gate.sh"), "npm test || true\n");
    const turn = move();
    const objects = await copy([base, turn]);
    const port = createGateChangesPort(git);
    const watch = { scripts: [], keys: [], files: ["gate.sh"] };
    const request = { root, base, tree: git.tree(root), watch, ignored: null, conversions: NO_CONVERSIONS };
    expect(port({ ...request, objects })).toEqual(['file "lib/tools/gate.sh"']);
    forge(was, inLib("rev-parse", "HEAD:tools"));
    expect(port(request)).toEqual([]);
    // The copy that is there holds what the id names, and the comparison reads that.
    expect(port({ ...request, objects })).toEqual(['file "lib/tools/gate.sh"']);
    const fresh = await copy([base, turn]);
    expect(() => port({ ...request, objects: fresh })).toThrow(notIts(was, lib));
  });

  test("does not change which commit is recorded for a submodule inside it", async () => {
    const { repo, root, lib, base, inLib, forge, git, copy } = withLib();
    const deps = inLib("rev-parse", "HEAD:deps");
    const other = inLib("ls-tree", "HEAD:deps").replace(/commit [0-9a-f]{40}/, `commit ${"1".repeat(40)}`);
    const shown = gitIn(repo, lib, ["mktree", "--missing"], `${other}\n`);
    forge(deps, shown);
    rmSync(join(lib, "deps/vendor"), { recursive: true });
    expect(git.notCheckedOut(root, base, {})).toEqual({ "lib/deps/vendor": "1".repeat(40) });
    const objects = await copy([base]);
    expect(() => git.notCheckedOut(root, base, {}, false, objects)).toThrow(notIts(deps, lib));
    expect(() => git.unrecordedSubmodules(root, base, NO_CONVERSIONS, objects)).toThrow(notIts(deps, lib));
  });
});

test("a tree without a file, stored under the id of one that names it, does not hide that a sparse submodule leaves it out", async () => {
  const { repo, root, lib, base, inLib, forge, git, copy } = withLib({
    "lib.js": "1\n",
    "src/a.js": "a\n",
    "src/b.js": "b\n",
  });
  inLib("sparse-checkout", "set", "--no-cone", "/*", "!/src/b.js");
  const sparse = git.notCheckedOut(root, base, {});
  // The patterns a turn rewrites leave out another file, and the setup command applies them.
  inLib("sparse-checkout", "set", "--no-cone", "/*", "!/src/a.js", "!/src/b.js");
  const objects = await copy([base]);
  expect(git.notCheckedOut(root, base, sparse, true, objects)).not.toEqual(sparse);
  const src = inLib("rev-parse", "HEAD:src");
  forge(src, gitIn(repo, lib, ["mktree"], `${inLib("ls-tree", "HEAD:src", "b.js")}\n`));
  expect(git.notCheckedOut(root, base, sparse, true)).toEqual(sparse);
  // The copy that is there holds what the id names, and the comparison reads that.
  expect(git.notCheckedOut(root, base, sparse, true, objects)).not.toEqual(sparse);
  const fresh = await copy([base]);
  expect(() => git.notCheckedOut(root, base, sparse, true, fresh)).toThrow(notIts(src, lib));
});

describe("the files git tracks in a submodule", () => {
  test("name it when the recorded commit does not hold one that is there, by its path and what it holds", () => {
    const { root, lib, base, inLib, git } = withLib();
    writeFileSync(join(lib, "src/extra.js"), "1\n");
    expect(git.alteredSubmodules(root, base)).toEqual({});
    inLib("add", "src/extra.js");
    const first = git.alteredSubmodules(root, base);
    expect(Object.keys(first)).toEqual(["lib"]);
    writeFileSync(join(lib, "src/extra.js"), "2\n");
    const other = git.alteredSubmodules(root, base);
    expect(Object.keys(other)).toEqual(["lib"]);
    expect(other).not.toEqual(first);
    writeFileSync(join(lib, "src/extra.js"), "1\n");
    expect(git.alteredSubmodules(root, base)).toEqual(first);
    // Tracked and gone: nothing the gate can load.
    rmSync(join(lib, "src/extra.js"));
    expect(git.alteredSubmodules(root, base)).toEqual({});
  });

  test("name it by the tree of a repository staged there as a submodule, the same for a new clone", () => {
    const { repo, root, lib, base, inLib, git } = withLib();
    const other = createFixtureRepo({ "o.js": "1\n" });
    onTestFinished(other.cleanup);
    const stage = (): Record<string, string> => {
      rmSync(join(lib, "other"), { recursive: true, force: true });
      gitIn(repo, lib, ["clone", "--quiet", other.dir, "other"]);
      inLib("-c", "advice.addEmbeddedRepo=false", "add", "other");
      return git.alteredSubmodules(root, base);
    };
    const first = stage();
    expect(Object.keys(first)).toEqual(["lib"]);
    expect(stage()).toEqual(first);
    writeFileSync(join(other.dir, "o.js"), "2\n");
    gitIn(other, other.dir, ["commit", "--quiet", "--all", "--message", "next"]);
    expect(stage()).not.toEqual(first);
  });

  test("name it when neither they nor the disk hold a file of the recorded commit, and not when only the disk lacks it", () => {
    const { root, lib, base, inLib, git } = withLib();
    rmSync(join(lib, "src/a.js"));
    expect(git.alteredSubmodules(root, base)).toEqual({});
    inLib("rm", "--quiet", "--cached", "src/a.js");
    expect(Object.keys(git.alteredSubmodules(root, base))).toEqual(["lib"]);
  });

  test("do not name it for a path its index has as unmerged, whose file is the commit's", async () => {
    const { repo, root, lib, base, inLib, git, copy } = withLib();
    const id = inLib("rev-parse", "HEAD:src/a.js");
    inLib("rm", "--quiet", "--cached", "src/a.js");
    const stages = [1, 2, 3].map((stage) => `100644 ${id} ${stage}\tsrc/a.js\n`);
    gitIn(repo, lib, ["update-index", "--index-info"], stages.join(""));
    expect(inLib("status", "--short")).toBe("UU src/a.js");
    expect(git.alteredSubmodules(root, base, await copy([base]))).toEqual({});
  });

  test("are the same with the copy as before it for a sparse index with a file of a directory it leaves out removed", async () => {
    const { root, base, inLib, git, copy } = withLib({
      "lib.js": "1\n",
      "src/a.js": "a\n",
      "o/x": "x\n",
      "o/y": "y\n",
    });
    inLib("sparse-checkout", "set", "--cone", "--sparse-index", "src");
    inLib("rm", "--quiet", "--sparse", "--cached", "o/y");
    // The index names the directory by a tree that no commit holds, and so no copy.
    expect(inLib("ls-files", "--sparse", "--", "o")).toBe("o/");
    const before = git.alteredSubmodules(root, base);
    expect(Object.keys(before)).toEqual(["lib"]);
    expect(git.alteredSubmodules(root, base, await copy([base]))).toEqual(before);
  });
});

test("a round's checkout of a submodule the run moved writes no file of one inside it, and runs no filter set there", async () => {
  const { repo, root, lib, base, inLib, move, git, copy } = withLib();
  const vendor = join(lib, "deps/vendor");
  writeFileSync(join(lib, "lib.js"), "2\n");
  const turn = move();
  const ran = join(dirname(repo.dir), "ran");
  const own = gitIn(repo, vendor, ["rev-parse", "--absolute-git-dir"]);
  mkdirSync(join(own, "info"), { recursive: true });
  writeFileSync(join(own, "info/attributes"), "* filter=turn\n");
  gitIn(repo, vendor, ["config", "filter.turn.smudge", `touch '${ran}'; cat`]);
  inLib("config", "submodule.recurse", "true");
  const request = { keep: [], before: base, setAside: false, objects: await copy([turn], [base], true) };
  git.checkOutAlone(join(repo.dir, ".git"), root, request);
  expect(readFileSync(join(lib, "lib.js"), "utf8")).toBe("2\n");
  expect(existsSync(ran)).toBe(false);
  expect(existsSync(join(vendor, "v.js"))).toBe(false);
});

test("an object the submodule's repository does not hold is passed over, and nothing is fetched for it", async () => {
  const { root, lib, base, inLib, store, git, copy } = withLib();
  const id = inLib("rev-parse", "HEAD:lib.js");
  rmSync(join(store, id.slice(0, 2), id.slice(2)));
  expect(git.alteredSubmodules(root, base, await copy([base]))).toEqual({});
  writeFileSync(join(lib, "lib.js"), "2\n");
  expect(Object.keys(git.alteredSubmodules(root, base, await copy([base])))).toEqual(["lib"]);
});

test("a partial clone that lacks the content of its sparse checkout's files is compared, and nothing is fetched", async () => {
  const { repo, root, lib, base, inLib, git, copy } = withLib({ "lib.js": "1\n", "src/a.js": "a\n" });
  const origin = inLib("remote", "get-url", "origin");
  gitIn(repo, origin, ["config", "uploadpack.allowFilter", "true"]);
  rmSync(lib, { recursive: true });
  gitIn(repo, root, ["clone", "--quiet", "--filter=blob:none", "--sparse", `file://${origin}`, "lib"]);
  const missing = (): string => inLib("rev-list", "--objects", "--missing=print", "HEAD", "--", "src");
  const lacked = missing();
  expect(lacked).toContain(`?${inLib("rev-parse", "HEAD:src/a.js")}`);
  expect(git.alteredSubmodules(root, base, await copy([base]))).toEqual({});
  // Something else wrote the file the sparse checkout left out: nothing here says what it should hold.
  mkdirSync(join(lib, "src"));
  writeFileSync(join(lib, "src/a.js"), "2\n");
  expect(Object.keys(git.alteredSubmodules(root, base, await copy([base])))).toEqual(["lib"]);
  expect(missing()).toBe(lacked);
});

test("a copy that git cannot finish is killed at its limit, and says which submodule it was of", async () => {
  const { repo, root, lib, base, inLib, store, copy } = withLib();
  const objects = await copy([base]);
  const id = inLib("rev-parse", "HEAD:lib.js");
  const file = join(store, id.slice(0, 2), id.slice(2));
  // git finds the object there, and waits to open it until something opens it to write, which nothing does.
  rmSync(file);
  execFileSync("mkfifo", [file]);
  writeFileSync(join(lib, "lib.js"), "2\n");
  const git = createGit(repo.env, { copyLimitMs: 1500 });
  expect(() => git.alteredSubmodules(root, base, objects)).toThrow(
    `the copy of the objects of the submodule checked out at ${JSON.stringify(lib)} was killed at its limit of 1.5s`,
  );
});

test("the copy is made once for each tree, in the copy of the project's objects", async () => {
  const { lib, inLib, git, base, copy } = withLib();
  const objects = await copy([base]);
  const packs = (): number => readdirSync(join(objects, "pack")).filter((name) => name.endsWith(".pack")).length;
  const tree = inLib("rev-parse", "HEAD^{tree}");
  const before = packs();
  git.holdTrees(lib, objects, [tree]);
  git.holdTrees(lib, objects, [tree]);
  expect(packs()).toBe(before + 1);
  expect(git.gitlinks(lib, tree, objects)).toHaveLength(1);
});
