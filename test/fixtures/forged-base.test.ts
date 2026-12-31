// What `run` reads of a base when a turn of an earlier run stored another object under the id of one of the base's
// (CORE-1535): the checkout is held against a copy of the base's trees, and what the setup command reaches is read from it.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, onTestFinished, test } from "vitest";
import { setupBaseOf, setupReach } from "../../src/gate/watch.js";
import { createGit } from "../../src/git.js";
import { copyRepositoryObjects } from "../../src/objects.js";
import { fakeLfsSettings, installFakeCrypt } from "../support/fake-filters.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";
import { type Forged, forgeObject, forgeTree, oldTree } from "../support/forged-tree.js";

const FORGE_PACKS = fileURLToPath(new URL("../support/forge-packs.mjs", import.meta.url));

const FILES = {
  ".gitignore": "*.cfg\n",
  "tools/setup.sh": "sh tools/install.sh\n",
  "tools/install.sh": ":\n",
};

function newRepo(files: Record<string, string> = FILES): FixtureRepo {
  const repo = createFixtureRepo(files);
  onTestFinished(repo.cleanup);
  return repo;
}

/** Runs `script` with `input` in `repo` and gives what it prints. */
function sh(repo: FixtureRepo, script: string, input = ""): string {
  return execFileSync("sh", ["-c", script], { cwd: repo.dir, env: repo.env, input, encoding: "utf8" }).trim();
}

/**
 * Stores `content` under the id of HEAD's file `path` in `repo` too, in an older pack that also holds the objects
 * `anchors`: a git that has read one of those just before gets that copy, and one that reads the id alone the true one.
 */
function storeTwice(repo: FixtureRepo, path: string, content: string, anchors: readonly string[]): string {
  const id = sh(repo, `git rev-parse HEAD:${path}`);
  const other = sh(repo, "git hash-object -w --stdin", content);
  sh(repo, `node "${FORGE_PACKS}" ${other} ${anchors.join(",")} ${id}=${other}`);
  return id;
}

/** The object directory of a copy of the commit and trees of HEAD in `repo`, made as `run` makes it. */
async function treesOf(repo: FixtureRepo): Promise<string> {
  const base = createGit(repo.env).head(repo.dir);
  const copy = await copyRepositoryObjects(repo.env, join(repo.dir, ".git"), [base], [], undefined, false);
  onTestFinished(copy.remove);
  return copy.objects;
}

/** What addWorktree gives for HEAD in `repo` with the base's trees in `objects`. */
function add(repo: FixtureRepo, objects?: string, name = "run") {
  const git = createGit(repo.env);
  return git.addWorktree(
    repo.dir,
    join(repo.stateHome, name),
    `pharn-loop/${name}`,
    git.head(repo.dir),
    undefined,
    objects,
  );
}

describe("addWorktree with a copy of the base's trees", () => {
  test.each<[string, string, Forged | null]>([
    ["changes", "setup.sh", { content: ":\n" }],
    ["makes executable", "setup.sh", { content: FILES["tools/setup.sh"], mode: "100755" }],
    ["adds", "extra.sh", { content: ":\n" }],
    ["adds where git ignores it", "extra.cfg", { content: "x\n" }],
    ["leaves out", "install.sh", null],
  ])("refuses a file another tree under an id of the base's %s, and leaves nothing", async (_, name, file) => {
    const repo = newRepo();
    const objects = await treesOf(repo);
    forgeTree(repo, "tools", { [name]: file });

    expect(() => add(repo, objects)).toThrow(`checked "tools/${name}" out otherwise than the base holds it`);

    expect(existsSync(join(repo.stateHome, "run"))).toBe(false);
    expect(repo.git("worktree", "list").trim().split("\n")).toHaveLength(1);
    expect(repo.git("branch", "--list", "pharn-loop/*")).toBe("");
  });

  test("names the file whose content is not its id's, not an attribute to commit", async () => {
    const repo = newRepo();
    const objects = await treesOf(repo);
    const id = repo.git("rev-parse", "HEAD:tools/setup.sh").trim();
    forgeObject(repo, id, ":\n");
    expect(() => add(repo, objects)).toThrow(
      `git's objects ${id} do not hold what their ids name, in the repository of the base`,
    );
  });

  test("records the same of an honest base that git's checkout converts as without the copy", async () => {
    const repo = newRepo({ "README.md": "# app\n" });
    for (const [key, value] of Object.entries(fakeLfsSettings(repo))) repo.git("config", key, value);
    installFakeCrypt(repo, {
      ".gitattributes": "*.bat text eol=crlf\n*.key filter=git-crypt\n*.bin filter=lfs\n",
      "a.bat": "a\nb\n",
      "s.key": "secret\n",
      "a.bin": "large\n",
    });
    repo.git("rm", "--quiet", "--cached", "-r", ".");
    repo.git("reset", "--quiet", "--hard");
    const conversions = add(repo, await treesOf(repo));
    expect(Object.keys(conversions.files)).toEqual(["s.key"]);
    expect(conversions).toEqual(add(repo, undefined, "other"));
  });

  test.each([
    ["GIT_DIR", { GIT_DIR: "meta.git", GIT_WORK_TREE: "." }],
    ["GIT_OBJECT_DIRECTORY", { GIT_OBJECT_DIRECTORY: "meta.git/objects" }],
  ])("puts the base's .gitattributes in the copy when %s is a relative path", async (name, variables) => {
    const repo = newRepo({ ...FILES, ".gitattributes": "*.sh text\n" });
    const objects = await treesOf(repo);
    renameSync(join(repo.dir, ".git"), join(repo.dir, "meta.git"));
    if (name !== "GIT_DIR") writeFileSync(join(repo.dir, ".git"), "gitdir: meta.git\n");
    expect(add({ ...repo, env: { ...repo.env, ...variables } }, objects).files).toEqual({});
  });

  test("takes a base whose trees have the modes an older git wrote, 040000 and 100664", async () => {
    const repo = newRepo();
    oldTree(repo, ["040000", "100664"]);
    expect(add(repo, await treesOf(repo)).files).toEqual({});
  });

  test("says to commit an attribute for a file a filter wrote, which it runs once and whose output may change", async () => {
    const repo = newRepo({ ...FILES, "a.txt": "one\n" });
    const runs = join(repo.stateHome, "runs");
    repo.git("config", "filter.x.smudge", `cat; echo run >> "${runs}"; wc -l < "${runs}"`);
    writeFileSync(join(repo.dir, ".git/info/attributes"), "a.txt filter=x\n");
    const objects = await treesOf(repo);
    expect(() => add(repo, objects)).toThrow(/"a\.txt".*: commit it there, such as/);
    expect(readFileSync(runs, "utf8")).toBe("run\n");
  });

  test("says that git read another object, not to commit an attribute, for a file only the worktree's git reads so", async () => {
    const repo = newRepo({ ...FILES, "a.bat": "one\n" });
    const blobs = sh(repo, "git ls-tree -r HEAD | grep -v a.bat | cut -d ' ' -f 3 | cut -f 1").split("\n");
    storeTwice(repo, "a.bat", "two\n", [sh(repo, "git rev-parse HEAD"), ...blobs]);
    // A git that reads no configuration, as the copy's, takes the true one from the multi-pack-index.
    sh(repo, "git config core.multiPackIndex false");
    const index = 'git multi-pack-index write --stdin-packs --preferred-pack="$(ls -t *.idx | head -1)"';
    sh(repo, `cd .git/objects/pack && ls *.idx | ${index}`);
    const objects = await treesOf(repo);
    expect(() => add(repo, objects)).toThrow(
      /^git reads an object .* and wrote "a\.bat" otherwise than the base holds it$/,
    );
  });
});

describe("what the setup command reaches, with a copy of the base's trees", () => {
  test("is read from the copy when the repository shows another tree", async () => {
    const repo = newRepo();
    const objects = await treesOf(repo);
    forgeTree(repo, "tools", { "setup.sh": { content: ":\n" }, "install.sh": null });
    const git = createGit(repo.env);
    expect(setupBaseOf(git, repo.dir, "HEAD").read("tools/setup.sh")).toBe(":\n");
    const base = setupBaseOf(git, repo.dir, "HEAD", objects);
    expect(base.read("tools/setup.sh")).toBe(FILES["tools/setup.sh"]);
    expect(base.read("tools/install.sh")).toBe(FILES["tools/install.sh"]);
  });

  test("throws for a file whose content is not its id's", async () => {
    const repo = newRepo();
    const id = repo.git("rev-parse", "HEAD:tools/setup.sh").trim();
    const objects = await treesOf(repo);
    forgeObject(repo, id, ":\n");
    const base = setupBaseOf(createGit(repo.env), repo.dir, "HEAD", objects);
    expect(() => base.read("tools/setup.sh")).toThrow(`git's object ${id} does not hold what its id names`);
  });

  test("throws for a file larger than one that is followed whose content is not its id's, and not for an honest one", async () => {
    const repo = newRepo();
    const files = createGit(repo.env).filesOf(repo.dir, "HEAD", undefined, await treesOf(repo));
    expect(files.texts(["tools/setup.sh"], 4)).toEqual(new Map([["tools/setup.sh", undefined]]));
    const id = repo.git("rev-parse", "HEAD:tools/setup.sh").trim();
    forgeObject(repo, id, "#".repeat(100));
    expect(() => files.texts(["tools/setup.sh"], 4)).toThrow(`git's object ${id} does not hold what its id names`);
  });

  test("throws for a package.json larger than git's output may be whose content is not its id's, and does not pass it over", async () => {
    // Its postinstall names a script, which an install of the setup command runs. Such a file counted as one with no script.
    const manifest = `${JSON.stringify({ scripts: { postinstall: "sh ../../tools/install.sh" } })}\n`;
    const repo = newRepo({ ...FILES, "package.json": "{}\n", "pkgs/a/package.json": manifest });
    const base = () => setupBaseOf(createGit(repo.env), repo.dir, "HEAD", objects);
    const objects = await treesOf(repo);
    expect(setupReach("npm ci", "{}\n", base()).files).toEqual(["tools/install.sh"]);
    const id = repo.git("rev-parse", "HEAD:pkgs/a/package.json").trim();
    forgeObject(repo, id, Buffer.alloc(65 * 1024 * 1024, " "));
    expect(() => setupReach("npm ci", "{}\n", base())).toThrow(`git's object ${id} does not hold what its id names`);
  });

  test("throws for a file git gives the size of another object for, stored under its id beside it", () => {
    const repo = newRepo({ "a.txt": "a\n", "z.sh": "sh b\n" });
    const id = storeTwice(repo, "z.sh", "#".repeat(100), [sh(repo, "git rev-parse HEAD:a.txt")]);
    const files = createGit(repo.env).filesOf(repo.dir, "HEAD");
    expect(() => files.texts(["a.txt", "z.sh"], 20)).toThrow(`git's object ${id} does not hold what its id names`);
  });

  test("throws for a tree git cannot read in a submodule whose commit is there, and passes over one whose commit is not", async () => {
    const lib = newRepo();
    const repo = newRepo({ "README.md": "# app\n" });
    const name = 'li"b\u009b';
    repo.git("clone", "--quiet", lib.dir, name);
    repo.git("-c", "advice.addEmbeddedRepo=false", "add", "--all");
    repo.git("commit", "--quiet", "--message", "a submodule");
    const objects = await treesOf(repo);
    const inLib = { ...repo, dir: join(repo.dir, name) };
    const [commit = "", tree = ""] = lib.git("rev-parse", "HEAD", "HEAD:tools").trim().split("\n");
    const read = () => setupBaseOf(createGit(repo.env), repo.dir, "HEAD", objects).read(`${name}/tools/setup.sh`);
    const gone = (id: string) => rmSync(join(inLib.dir, ".git/objects", id.slice(0, 2), id.slice(2)), { force: true });
    forgeObject(inLib, tree, "garbage", "tree");
    expect(read).toThrow(`git cannot list the files of the submodule checked out at ${JSON.stringify(inLib.dir)}: `);
    gone(tree);
    expect(read).toThrow(tree);
    gone(commit);
    expect(read()).toBeUndefined();
  });

  test("throws for such a tree in a checked-out submodule, and does not pass over the submodule", async () => {
    const lib = newRepo();
    const repo = newRepo({ "README.md": "# app\n" });
    repo.git("clone", "--quiet", lib.dir, "lib");
    writeFileSync(join(repo.dir, ".gitmodules"), `[submodule "lib"]\n\tpath = lib\n\turl = ${lib.dir}\n`);
    repo.git("-c", "advice.addEmbeddedRepo=false", "add", "--all");
    repo.git("commit", "--quiet", "--message", "a submodule");
    const objects = await treesOf(repo);
    const id = forgeTree({ ...repo, dir: join(repo.dir, "lib") }, "tools", { "setup.sh": { content: ":\n" } });
    const base = setupBaseOf(createGit(repo.env), repo.dir, "HEAD", objects);
    expect(() => base.read("lib/tools/setup.sh")).toThrow(
      `git's objects ${id} do not hold what their ids name, in the repository of the submodule`,
    );
  });
});
