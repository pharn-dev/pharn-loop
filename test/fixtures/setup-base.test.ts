// What `run` reads of the base before it makes the worktree, against real repositories: the files the setup command
// reaches (setupBaseOf and setupReach) and the reader below them (`filesOf`). In a partial clone the contents it lacks
// are fetched, together, and a fetch that fails or does not end is an error, never a file that is absent.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { createWatchAfterSetupPort, gateFileMatcher, setupBaseOf, setupReach } from "../../src/gate/watch.js";
import { createGit, type Git } from "../../src/git.js";
import { copyRepositoryObjects } from "../../src/objects.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";
import { forgeObject } from "../support/forged-tree.js";
import { type PartialClone, partialClone } from "../support/partial-clone.js";

const PACKAGES = 40;

/**
 * A repository of PACKAGES workspace packages: each one's `postinstall` names a script of its own, which names a file,
 * which names another, so an install reaches three files of each package, one below the other.
 */
function workspace(): Record<string, string> {
  const files: Record<string, string> = {
    "package.json": '{"name":"root","private":true}\n',
    "pnpm-workspace.yaml": "packages:\n  - packages/*\n",
    "docs/unread.md": "nothing names it\n",
  };
  for (let at = 0; at < PACKAGES; at++) {
    const dir = `packages/p${at}`;
    files[`${dir}/package.json`] = JSON.stringify({ name: `p${at}`, scripts: { postinstall: "sh tools/build.sh" } });
    files[`${dir}/tools/build.sh`] = `cat load.js # ${at}\n`;
    files[`${dir}/tools/load.js`] = `require("./last.js"); // ${at}\n`;
    files[`${dir}/tools/last.js`] = `// ${at}\n`;
  }
  return files;
}

function newRepo(files: Record<string, string>): FixtureRepo {
  const repo = createFixtureRepo(files);
  onTestFinished(repo.cleanup);
  return repo;
}

/** What `setup` reaches of HEAD in `repo`, read as `run` reads it. */
function reach(repo: FixtureRepo, setup = "npm ci"): ReturnType<typeof setupReach> {
  const git = createGit(repo.env, { fetches: true });
  const base = git.head(repo.dir);
  return setupReach(setup, git.showFile(repo.dir, base, "package.json"), setupBaseOf(git, repo.dir, base));
}

/** Points the remote of `clone` at a script that writes what git was told about prompts, and then does not answer. */
function stall(clone: Pick<PartialClone, "stateHome" | "git">): { said: string } {
  const said = join(clone.stateHome, "env.txt");
  const remote = join(clone.stateHome, "remote.sh");
  writeFileSync(remote, `printf '%s %s\\n' "$GIT_TERMINAL_PROMPT" "$GCM_INTERACTIVE" > '${said}'\nexec sleep 10\n`);
  clone.git("config", "protocol.ext.allow", "always");
  clone.git("remote", "set-url", "origin", `ext::sh ${remote}`);
  return { said };
}

describe("what an install as the setup command reaches", () => {
  test("in a sparse partial clone it is what a full one reaches, in one fetch for each level of files", () => {
    const origin = newRepo(workspace());
    const clone = partialClone(origin);
    const lacked = clone.lacks().length;
    // Every file but the two of the top directory.
    expect(lacked).toBe(4 * PACKAGES + 1);

    const reached = reach(clone);

    expect(reached).toEqual(reach(origin));
    expect(reached.files).toHaveLength(3 * PACKAGES);
    // The package.json files, the scripts they name, the files those name, and the files those name.
    expect(clone.fetches()).toBe(4);
    // Nothing was fetched that nothing names.
    expect(clone.lacks()).toEqual([`?${origin.git("rev-parse", "HEAD:docs/unread.md").trim()}`]);

    expect(reach(clone)).toEqual(reached);
    expect(clone.fetches()).toBe(0);
  });

  test("the git calls grow with how deep the files are, not with how many there are", () => {
    const trace = (files: Record<string, string>): number => {
      const repo = newRepo(files);
      const log = join(repo.stateHome, "trace.json");
      reach({ ...repo, env: { ...repo.env, GIT_TRACE2_EVENT: log } });
      return readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => line.includes('"event":"start"')).length;
    };
    const all = workspace();
    const one = Object.fromEntries(Object.entries(all).filter(([path]) => !/^packages\/p[1-9]/u.test(path)));
    expect(trace(all)).toBe(trace(one));
  });

  test("a fetch that fails is an error with what git said, not a file that is absent or not followed", () => {
    const clone = partialClone(newRepo(workspace()));
    const gone = join(clone.stateHome, "gone");
    clone.git("remote", "set-url", "origin", `file://${gone}`);
    expect(() => reach(clone)).toThrow(gone);
    expect(() => reach(clone, "sh packages/p0/tools/build.sh")).toThrow(gone);
    // Nothing the setup command reaches is missing: nothing is fetched.
    clone.fetches();
    expect(reach(clone, "make").files).toEqual([]);
    expect(clone.fetches()).toBe(0);
  });

  test("a submodule the base records is no file of it, and nothing is fetched for its commit", () => {
    const origin = newRepo(workspace());
    origin.git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},vendor/lib`);
    origin.git("commit", "--quiet", "--message", "a submodule");
    const clone = partialClone(origin);
    expect(reach(clone, "cat vendor/lib").files).toEqual([]);
    expect(createGit(clone.env, { fetches: true }).showFile(clone.dir, "HEAD", "vendor/lib")).toBeNull();
    expect(clone.fetches()).toBe(0);
  });

  test("files of a checked-out submodule are read together too, at the commit the base records", () => {
    const lib = newRepo(workspace());
    const repo = newRepo({ "package.json": "{}\n" });
    const clone = partialClone(lib);
    mkdirSync(join(repo.dir, "vendor"));
    repo.git("clone", "--quiet", "--filter=blob:none", "--no-checkout", `file://${lib.dir}`, "vendor/lib");
    repo.git("-c", "advice.addEmbeddedRepo=false", "add", "vendor/lib");
    repo.git("commit", "--quiet", "--message", "a submodule");
    const names = Array.from({ length: PACKAGES }, (_, at) => `vendor/lib/packages/p${at}/tools/build.sh`);
    const reached = reach({ ...repo, env: clone.env }, `cat ${names.join(" ")}`);
    expect(reached.files).toHaveLength(3 * PACKAGES);
    // build.sh, load.js and last.js of every package.
    expect(clone.fetches()).toBe(3);
  });

  test("a submodule whose files cannot be listed within the time limit is an error, not one that is not followed", () => {
    const lib = newRepo(workspace());
    lib.git("config", "uploadpack.allowFilter", "true");
    const repo = newRepo({ "package.json": "{}\n" });
    mkdirSync(join(repo.dir, "vendor"));
    // Without the trees too: listing the files is a fetch.
    repo.git("clone", "--quiet", "--filter=tree:0", "--no-checkout", `file://${lib.dir}`, "vendor/lib");
    repo.git("-c", "advice.addEmbeddedRepo=false", "add", "vendor/lib");
    repo.git("commit", "--quiet", "--message", "a submodule");
    stall({ stateHome: repo.stateHome, git: (...args) => repo.git("-C", "vendor/lib", ...args) });
    const git = createGit(repo.env, { fetches: true });
    const limited = { ...git, filesOf: (cwd: string, treeish: string) => git.filesOf(cwd, treeish, 1_500) };
    const base = setupBaseOf(limited, repo.dir, "HEAD");
    expect(() => setupReach("sh vendor/lib/packages/p0/tools/build.sh", null, base)).toThrow(/killed at its limit/);
  });

  test("a submodule that is hidden, as one that is not checked out, is named and not followed, and unread names it", () => {
    const repo = newRepo({ "package.json": "{}\n" });
    for (const name of ["one", "two"]) {
      const lib = newRepo({ "setup.sh": `sh ${name}/other.sh\n`, "other.sh": ":\n" });
      repo.git("clone", "--quiet", lib.dir, name);
      repo.git("-c", "advice.addEmbeddedRepo=false", "add", name);
    }
    repo.git("commit", "--quiet", "--message", "submodules");
    const read = (...hidden: string[]) => {
      const base = setupBaseOf(createGit(repo.env), repo.dir, "HEAD", undefined, hidden);
      return { files: setupReach("sh one/setup.sh && sh two/setup.sh", null, base).files, unread: base.unread() };
    };
    expect(read().unread).toEqual([]);
    expect(read("one")).toEqual({ files: ["one/setup.sh", "two/other.sh", "two/setup.sh"], unread: ["one"] });
    rmSync(join(repo.dir, "one"), { recursive: true });
    expect(read()).toEqual(read("one"));
  });
});

describe("the file of the base that a name finds", () => {
  const LIB = { "Tools/x.sh": "sh Tools/y.sh\n" };
  /** What `run` reads of HEAD in `repo`, with letter case folded or not, and its submodules `hidden`. */
  const baseOf = (repo: FixtureRepo, folds: boolean, ...hidden: string[]) =>
    setupBaseOf(createGit(repo.env), repo.dir, "HEAD", undefined, hidden, folds);

  test("is one in another letter case only where the file system folds it, and one in another Unicode form everywhere", () => {
    const repo = newRepo({ "tools/make.js": "// make\n", "caf\u00e9.sh": ":\n" });
    const [folded, exact] = [baseOf(repo, true), baseOf(repo, false)];
    expect(folded.nameOf?.("Tools/Make.JS")).toBe("tools/make.js");
    expect(folded.read("Tools/Make.JS")).toBe("// make\n");
    expect(folded.nameOf?.("CAFE\u0301.sh")).toBe("caf\u00e9.sh");
    expect(exact.nameOf?.("Tools/Make.JS")).toBe("Tools/Make.JS");
    expect(exact.read("Tools/Make.JS")).toBeNull();
    for (const base of [folded, exact]) {
      expect(base.nameOf?.("cafe\u0301.sh")).toBe("caf\u00e9.sh");
      expect(base.read("cafe\u0301.sh")).toBe(":\n");
      expect(base.nameOf?.("tools/other.js")).toBe("tools/other.js");
      expect(base.read("tools/other.js")).toBeNull();
    }
  });

  test("is the one of its exact name where the base holds two that differ in letter case", () => {
    const repo = newRepo({ "setup.sh": ":\n" });
    // From the index alone: the file system may not hold both.
    const blob = repo.git("rev-parse", "HEAD:setup.sh").trim();
    repo.git("-c", "core.ignoreCase=false", "update-index", "--add", "--cacheinfo", `100644,${blob},Setup.sh`);
    repo.git("commit", "--quiet", "--message", "a second name");
    const base = baseOf(repo, true);
    expect(["Setup.sh", "setup.sh", "SETUP.sh"].map((path) => base.nameOf?.(path))).toEqual([
      "Setup.sh",
      "setup.sh",
      "Setup.sh",
    ]);
  });

  test("is in a submodule whose path is in another letter case too, and keeps the asked name in one that cannot be read", () => {
    const repo = newRepo({ "package.json": "{}\n" });
    mkdirSync(join(repo.dir, "vendor"));
    repo.git("clone", "--quiet", newRepo(LIB).dir, "vendor/lib");
    repo.git("-c", "advice.addEmbeddedRepo=false", "add", "vendor/lib");
    repo.git("commit", "--quiet", "--message", "a submodule");
    const base = baseOf(repo, true);
    expect(base.nameOf?.("Vendor/LIB/tools/X.sh")).toBe("vendor/lib/Tools/x.sh");
    expect(base.read("Vendor/LIB/tools/X.sh")).toBe(LIB["Tools/x.sh"]);
    expect(base.nameOf?.("Vendor/LIB/none.sh")).toBe("Vendor/LIB/none.sh");
    expect(baseOf(repo, false).nameOf?.("Vendor/LIB/tools/X.sh")).toBe("Vendor/LIB/tools/X.sh");
    const hidden = baseOf(repo, true, "vendor/lib");
    expect(hidden.nameOf?.("Vendor/LIB/tools/X.sh")).toBe("vendor/lib/tools/X.sh");
    expect(hidden.read("Vendor/LIB/tools/X.sh")).toBeUndefined();
    expect(hidden.unread()).toEqual(["vendor/lib"]);
  });

  test("is in the submodule of its exact path where the base records two that differ in letter case", () => {
    const repo = newRepo({ "package.json": "{}\n" });
    // From the index alone: the file system may not hold both.
    const commit = repo.git("rev-parse", "HEAD").trim();
    for (const path of ["vendor/Lib", "vendor/lib"]) {
      repo.git("-c", "core.ignoreCase=false", "update-index", "--add", "--cacheinfo", `160000,${commit},${path}`);
    }
    repo.git("commit", "--quiet", "--message", "two submodules");
    const base = baseOf(repo, true);
    expect(["vendor/lib/x.sh", "VENDOR/LIB/x.sh"].map((path) => base.nameOf?.(path))).toEqual([
      "vendor/lib/x.sh",
      "vendor/Lib/x.sh",
    ]);
  });

  test("stands for the name the text gives too: a turn that adds that one adds a gate file", () => {
    const guarded = (name: string): string => `[ -f ./${name} ] && sh ./${name}\n`;
    const repo = newRepo({
      "caf\u00e9.sh": ":\n",
      "setup.sh": guarded("cafe\u0301.sh"),
      "capitals.sh": guarded("CAF\u00c9.sh"),
    });
    // Linux tells the two Unicode forms apart, and a file system no name of which tells may tell the two cases apart.
    for (const [setup, folds, added] of [
      ["sh setup.sh", false, "cafe\u0301.sh"],
      ["sh capitals.sh", true, "CAF\u00c9.sh"],
    ] as const) {
      const { files } = setupReach(setup, null, baseOf(repo, folds));
      expect(files).toContain("caf\u00e9.sh");
      expect([added].filter(gateFileMatcher(files))).toEqual([added]);
    }
  });

  test("is read ahead under the name asked for", () => {
    const repo = newRepo({ "setup.sh": "sh Tools/A.sh\n", "tools/a.sh": "sh tools/B.sh\n", "tools/b.sh": ":\n" });
    const base = baseOf(repo, true);
    base.ahead?.(["Setup.sh", "Tools/A.sh"]);
    expect(base.read("Setup.sh")).toBe("sh Tools/A.sh\n");
    expect(base.read("Tools/A.sh")).toBe("sh tools/B.sh\n");
    expect(setupReach("sh Setup.sh", null, base).files).toEqual(["setup.sh", "tools/a.sh", "tools/b.sh"]);
  });
});

describe("filesOf", () => {
  test("lists files, symbolic links included, and gives a larger file than asked for as undefined", () => {
    const repo = newRepo({ "a.txt": "a\n", "dir/b.txt": "bbbb\n", "same.txt": "a\n", "café :x.txt": "é\n" });
    const files = createGit(repo.env).filesOf(repo.dir, "HEAD");
    expect([...files.paths].sort()).toEqual(["a.txt", "café :x.txt", "dir/b.txt", "same.txt"]);
    expect(files.texts(["a.txt", "same.txt", "dir/b.txt", "dir", "absent"], 2)).toEqual(
      new Map([
        ["a.txt", "a\n"],
        ["same.txt", "a\n"],
        ["dir/b.txt", undefined],
      ]),
    );
    expect(files.texts(["dir/b.txt", "café :x.txt"])).toEqual(
      new Map([
        ["dir/b.txt", "bbbb\n"],
        ["café :x.txt", "é\n"],
      ]),
    );
    expect(files.texts([])).toEqual(new Map());
    expect(() => createGit(repo.env).filesOf(repo.dir, "no-such-ref")).toThrow(/no-such-ref/);
  });

  test("gives up on a remote that does not answer, at its time limit, asking for no password", () => {
    const clone = partialClone(newRepo(workspace()));
    const { said } = stall(clone);
    const files = createGit(clone.env, { fetches: true }).filesOf(clone.dir, "HEAD", 1_500);
    const started = Date.now();
    expect(() => files.texts(["docs/unread.md"])).toThrow(/reading the files of HEAD was killed at its limit of 1\.5s/);
    // The remote holds the fetch for 10 s: the limit ended it before that.
    expect(Date.now() - started).toBeLessThan(8_000);
    expect(readFileSync(said, "utf8")).toBe("0 never\n");
  });
});

describe("showFile in a partial clone", () => {
  test("throws when it cannot fetch the file, and says null only of a path that is not there", () => {
    const clone = partialClone(newRepo(workspace()));
    clone.git("remote", "set-url", "origin", `file://${join(clone.stateHome, "gone")}`);
    const git = createGit(clone.env, { fetches: true });
    expect(() => git.showFile(clone.dir, "HEAD", "docs/unread.md")).toThrow(/gone/);
    expect(git.showFile(clone.dir, "HEAD", "docs/absent.md")).toBeNull();
    expect(git.showFile(clone.dir, "HEAD", "docs")).toBeNull();
    expect(existsSync(join(clone.dir, "docs"))).toBe(false);
  });
});

describe("what the setup command reaches in a submodule it checked out in the run's worktree (CORE-1603)", () => {
  const SETUP = "sh lib/tools/setup.sh";
  const WATCH = { scripts: ["test"], keys: ["jest"], files: ["lib/tools/setup.sh"] };

  /**
   * A run's worktree of a checkout that records the submodule lib, whose files are `lib`, and has it not checked out. Its
   * package.json holds `scripts`.
   */
  function worktree(lib: Record<string, string>, scripts = '{"prepare":"sh hooks.sh"}') {
    const origin = newRepo(lib);
    origin.git("config", "uploadpack.allowFilter", "true");
    origin.git("config", "uploadpack.allowAnySHA1InWant", "true");
    const repo = newRepo({ "package.json": `{"scripts":${scripts}}\n`, "hooks.sh": ":\n" });
    repo.git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", `file://${origin.dir}`, "lib");
    repo.git("commit", "--quiet", "--message", "lib");
    repo.git("submodule", "--quiet", "deinit", "--force", "lib");
    const root = join(repo.dir, "..", "worktree");
    repo.git("worktree", "add", "--quiet", "--detach", root);
    const at = (...args: string[]): string => repo.git("-C", root, ...args);
    /** The run's watch then, as the driver asks for it: with a git that fetches nothing, and `failing` in place of it. */
    const watchThen = async (failing: Partial<Git> = {}) => {
      const git = { ...createGit(repo.env), ...failing };
      const base = git.head(root);
      const { objects, remove } = await copyRepositoryObjects(
        repo.env,
        join(repo.dir, ".git"),
        [base],
        [],
        undefined,
        false,
      );
      onTestFinished(remove);
      const request = { root, base, tree: git.tree(root), setup: SETUP, watch: WATCH, objects };
      return createWatchAfterSetupPort(git)(request);
    };
    return { root, at, watchThen, origin };
  }

  test("counts too, with the package scripts it names, and nothing is taken out", async () => {
    const run = worktree({ "tools/setup.sh": "sh lib/tools/install.sh\nnpm run prepare\n", "tools/install.sh": ":\n" });
    expect(await run.watchThen()).toBe(WATCH);
    run.at("-c", "protocol.file.allow=always", "submodule", "--quiet", "update", "--init");
    expect(await run.watchThen()).toEqual({
      scripts: ["postprepare", "prepare", "preprepare", "test"],
      keys: ["jest"],
      files: ["lib/tools/setup.sh", "hooks.sh", "lib/tools/install.sh"],
    });
  });

  test("a file that a sparse partial clone lacks is named and not followed, and stops nothing", async () => {
    const files = { "tools/setup.sh": "cat lib/docs/a.md; sh lib/tools/b.sh\n", "tools/b.sh": ":\n" };
    const run = worktree({ ...files, "docs/a.md": "sh c.sh\n", "docs/c.sh": ":\n" });
    const lib = join(run.root, "lib");
    run.at("clone", "--quiet", "--filter=blob:none", "--no-checkout", `file://${run.origin.dir}`, lib);
    run.at("-C", lib, "sparse-checkout", "set", "tools");
    run.at("-C", lib, "checkout", "--quiet");
    expect(existsSync(join(lib, "docs"))).toBe(false);
    expect((await run.watchThen()).files).toEqual(["lib/tools/setup.sh", "lib/docs/a.md", "lib/tools/b.sh"]);
  });

  test("a file of the submodule that does not hold what its id names is an error", async () => {
    const run = worktree({ "tools/setup.sh": "sh lib/tools/install.sh\n", "tools/install.sh": ":\n" });
    const lib = join(run.root, "lib");
    run.at("clone", "--quiet", run.origin.dir, lib);
    const id = run.origin.git("rev-parse", "HEAD:tools/setup.sh").trim();
    forgeObject({ ...run.origin, dir: lib }, id, ":\n", "blob");
    await expect(run.watchThen()).rejects.toThrow(`git's object ${id} does not hold what its id names`);
  });

  test("a file git checked out and cannot read here, as its object says another size, is an error and not passed over", async () => {
    const script = "sh lib/tools/install.sh\n";
    const run = worktree({ "tools/setup.sh": script, "tools/install.sh": ":\n" });
    const id = run.origin.git("rev-parse", "HEAD:tools/setup.sh").trim();
    forgeObject(run.origin, id, script, "blob", 1000);
    // By its path, as from a remote on the same machine: git copies the objects as they are.
    run.at("clone", "--quiet", run.origin.dir, join(run.root, "lib"));
    expect(readFileSync(join(run.root, "lib/tools/setup.sh"), "utf8")).toBe(script);
    await expect(run.watchThen()).rejects.toThrow("git cat-file --batch ended inside an object");
  });

  test("a file that is on disk with other content, whose own content the submodule's repository lacks by now, is an error and not passed over", async () => {
    const run = worktree({ "tools/setup.sh": "sh lib/tools/install.sh\n", "tools/install.sh": ":\n" });
    const lib = join(run.root, "lib");
    run.at("clone", "--quiet", run.origin.dir, lib);
    const id = run.origin.git("rev-parse", "HEAD:tools/setup.sh").trim();
    // With the commit's content on disk, the tree the driver takes of the worktree stores the object again, and the file
    // is followed. With other content there, what the setup command runs and reaches cannot be told.
    rmSync(join(lib, ".git", "objects", id.slice(0, 2), id.slice(2)));
    expect((await run.watchThen()).files).toEqual(["lib/tools/setup.sh", "lib/tools/install.sh"]);
    rmSync(join(lib, ".git", "objects", id.slice(0, 2), id.slice(2)));
    writeFileSync(join(lib, "tools/setup.sh"), "sh lib/tools/other.sh\n");
    await expect(run.watchThen()).rejects.toThrow(
      '"lib/tools/setup.sh" is on disk, where the setup command can run it, and its content cannot be read',
    );
  });

  test("a submodule whose files cannot be listed since git did not start is an error and not passed over", async () => {
    const run = worktree({ "tools/setup.sh": ":\n" });
    run.at("clone", "--quiet", run.origin.dir, join(run.root, "lib"));
    const { filesOf } = createGit(run.origin.env);
    const failing: Partial<Git> = {
      filesOf: (cwd, ...rest) => {
        if (cwd !== join(run.root, "lib")) return filesOf(cwd, ...rest);
        throw Object.assign(new Error("spawnSync git EAGAIN"), { code: "EAGAIN" });
      },
      holdsCommit: () => false,
    };
    await expect(run.watchThen(failing)).rejects.toThrow("spawnSync git EAGAIN");
  });

  test("a package script it names that package.json writes twice is an error that says so", async () => {
    const run = worktree(
      { "tools/setup.sh": "npm run prepare\n" },
      '{"prepare":"sh hooks.sh","prepare":"sh hooks.sh"}',
    );
    run.at("clone", "--quiet", run.origin.dir, join(run.root, "lib"));
    const base = run.at("rev-parse", "HEAD").trim();
    await expect(run.watchThen()).rejects.toThrow(
      `package.json at ${base} writes twice a script or key the run compares with the base, in package.json script "prepare": `,
    );
  });
});
