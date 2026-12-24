// The git directory a check reads the run through (CORE-1276): what an agent turn writes to the repository's is not read,
// and a repository of every kind a run works in reads as it does through its own.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { type GitDir, makeGitDir, readThroughCopy } from "../../src/gate/git-dir.js";
import { createGit } from "../../src/git.js";
import { createFixtureRepo, type FixtureRepo, isolatedGitEnv } from "../support/fixture-repo.js";

const CALC = "add();\nsub();\n";
const FORGE_OBJECT = fileURLToPath(new URL("../support/forge-object.mjs", import.meta.url));

/** A repository whose HEAD commit changes calc.js of its base, with a blank line between what it keeps and adds. */
function changed(): { repo: FixtureRepo; base: string } {
  const repo = createFixtureRepo({ "src/calc.js": `${CALC}\n// the end\n`, "src/old.js": "old();\n" });
  onTestFinished(repo.cleanup);
  const base = repo.git("rev-parse", "HEAD").trim();
  writeFileSync(join(repo.dir, "src/calc.js"), `${CALC}mul();\n\ndiv();\n// the end\n`);
  repo.git("commit", "--quiet", "--all", "--message", "change");
  return { repo, base };
}

/** The check's git directory of the work tree at `cwd`, of the repository whose git directory git finds from there. */
function made(env: NodeJS.ProcessEnv, cwd: string): GitDir {
  const git = makeGitDir(env, cwd, createGit(isolatedGitEnv()).commonDir(cwd));
  onTestFinished(git.remove);
  return git;
}

/**
 * What pharn-guard 0.17.0 asks git, with its own arguments, and the diff with only those that 0.16.0 gave it: the
 * others turn off some of the settings below by name, and the check's git directory has to hold without them.
 */
function read(env: NodeJS.ProcessEnv, cwd: string, base: string): string[] {
  const prefixes = ["--src-prefix=a/", "--dst-prefix=b/"];
  return [
    ["rev-parse", "--show-toplevel"],
    ["rev-parse", "--verify", "--quiet", "--end-of-options", "HEAD^{commit}"],
    ["merge-base", base, "HEAD"],
    [
      "diff",
      "--no-relative",
      "-O/dev/null",
      "--unified=0",
      "--inter-hunk-context=0",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--submodule=short",
      "--ignore-submodules=none",
      "--diff-algorithm=myers",
      "--indent-heuristic",
      "--find-renames",
      "-l1000",
      ...prefixes,
      "--end-of-options",
      `${base}...HEAD`,
    ],
    ["ls-files", "-z", "--full-name", "--", ":/"],
    ["ls-tree", "-r", "-l", "-z", "--full-tree", "HEAD"],
    [
      "diff",
      "--unified=0",
      "--no-color",
      "--no-ext-diff",
      "--find-renames",
      ...prefixes,
      "--end-of-options",
      `${base}...HEAD`,
    ],
  ].map((args) => execFileSync("git", args, { cwd, env, encoding: "utf8" }));
}

describe("what an agent turn can write to the repository's git directory", () => {
  // Each value is `COMMAND` where the setting names a command git runs.
  test.each([
    ["diff.default.textconv", "COMMAND"],
    ["core.fsmonitor", "COMMAND"],
    ["diff.default.xfuncname", "^.*$"],
    ["diff.default.binary", "true"],
    ["core.bigFileThreshold", "1"],
    ["diff.interHunkContext", "1000"],
    ["core.abbrev", "40"],
    ["diff.orderFile", "/no/such/file"],
  ])("%s changes nothing pharn-guard reads, and runs nothing", (key, value) => {
    const { repo, base } = changed();
    const before = read(repo.env, repo.dir, base);
    const ran = join(repo.stateHome, "ran");
    mkdirSync(repo.stateHome, { recursive: true });
    repo.git("config", key, value === "COMMAND" ? `echo ran >> '${ran}'; echo same; :` : value);

    expect(read(made(repo.env, repo.dir).env, repo.dir, base)).toEqual(before);
    expect(existsSync(ran)).toBe(false);
  });

  test("nor do an included file, the worktree's own configuration, info/attributes and the index", () => {
    const { repo, base } = changed();
    const before = read(repo.env, repo.dir, base);
    writeFileSync(join(repo.dir, ".git", "more"), '[diff "default"]\n\tinterHunkContext = 1000\n\tbinary = true\n');
    repo.git("config", "include.path", "more");
    repo.git("config", "extensions.worktreeConfig", "true");
    repo.git("config", "--worktree", "core.worktree", repo.stateHome);
    mkdirSync(join(repo.dir, ".git", "info"), { recursive: true });
    writeFileSync(join(repo.dir, ".git", "info", "attributes"), "* -diff\n");
    execFileSync("git", ["update-index", "--force-remove", "src/old.js"], {
      cwd: repo.dir,
      env: { ...repo.env, GIT_WORK_TREE: repo.dir, GIT_DIR: join(repo.dir, ".git") },
    });

    expect(read(made(repo.env, repo.dir).env, repo.dir, base)).toEqual(before);
  });
});

test("no setting of the environment or of the user reaches it, and no variable that points git elsewhere", () => {
  const { repo, base } = changed();
  const before = read(repo.env, repo.dir, base);
  const home = join(repo.stateHome, "home");
  mkdirSync(join(home, "git"), { recursive: true });
  writeFileSync(join(home, "git", "attributes"), "* -diff\n");
  writeFileSync(join(home, "git", "config"), '[diff "default"]\n\tbinary = true\n');
  const env: NodeJS.ProcessEnv = {
    ...repo.env,
    XDG_CONFIG_HOME: home,
    GIT_DIR: join(home, "none"),
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "diff.default.binary",
    GIT_CONFIG_VALUE_0: "true",
    GIT_CONFIG_PARAMETERS: "'diff.default.binary'='true'",
    GIT_DIFF_OPTS: "-u30",
  };
  delete env.GIT_CONFIG_GLOBAL;
  const git = made(env, repo.dir);

  expect(read(git.env, repo.dir, base)).toEqual(before);
  expect(git.env).toMatchObject({ GIT_CONFIG_GLOBAL: devNull, GIT_NO_REPLACE_OBJECTS: "1", XDG_CONFIG_HOME: home });
});

describe("an honest repository reads as through its own git directory", () => {
  const same = (repo: FixtureRepo, cwd: string, base: string): void => {
    const own = read(made(repo.env, cwd).env, cwd, base);
    expect(own).toEqual(read(repo.env, cwd, base));
  };

  test("a linked worktree, whose index git shares in parts", () => {
    const { repo, base } = changed();
    const path = join(repo.stateHome, "linked");
    repo.git("worktree", "add", "--quiet", "--detach", path);
    execFileSync("git", ["update-index", "--split-index"], { cwd: path, env: repo.env });
    same(repo, path, base);
  });

  test("a shallow clone cut at the base, and one that borrows its objects", () => {
    const { repo, base } = changed();
    repo.git("commit", "--quiet", "--allow-empty", "--message", "one more");
    const shallow = join(repo.stateHome, "shallow");
    repo.git("clone", "--quiet", "--depth", "3", `file://${repo.dir}`, shallow);
    same(repo, shallow, base);
    const tip = repo.git("rev-parse", "HEAD").trim();
    const cut = join(repo.stateHome, "cut");
    repo.git("clone", "--quiet", "--depth", "1", `file://${repo.dir}`, cut);
    same(repo, cut, tip);
    const shared = join(repo.stateHome, "shared");
    repo.git("clone", "--quiet", "--shared", repo.dir, shared);
    same(repo, shared, base);
  });

  test("a sparse partial clone, which lacks files of HEAD, and nothing is fetched for it", () => {
    const { repo } = changed();
    mkdirSync(join(repo.dir, "docs"));
    writeFileSync(join(repo.dir, "docs", "a.md"), "a\n");
    repo.git("add", "--all");
    repo.git("commit", "--quiet", "--message", "docs");
    repo.git("config", "uploadpack.allowFilter", "true");
    const clone = join(repo.stateHome, "partial");
    repo.git("clone", "--quiet", "--filter=blob:none", "--sparse", `file://${repo.dir}`, clone);
    const inClone = (...args: string[]): string =>
      execFileSync("git", args, { cwd: clone, env: repo.env, encoding: "utf8" });
    inClone("sparse-checkout", "set", "src");
    const missing = (): string => inClone("rev-list", "--objects", "--missing=print", "HEAD", "--", "docs");
    const lacked = missing();
    expect(lacked).toMatch(/^\?/m);
    const base = inClone("rev-parse", "HEAD").trim();
    writeFileSync(join(clone, "src", "calc.js"), "more();\n");
    inClone("-c", "user.name=a", "-c", "user.email=a@a.invalid", "commit", "--quiet", "--all", "--message", "change");

    const [, , , diff = "", files = ""] = read(made(repo.env, clone).env, clone, base);
    expect(diff).toContain("+more();");
    expect(files.split("\0")).toContain("docs/a.md");
    expect(missing()).toBe(lacked);
  });

  test("a SHA-256 repository at a path with a line break", () => {
    const { repo } = changed();
    const dir = join(repo.stateHome, "a b\né");
    repo.git("init", "--quiet", "--object-format=sha256", dir);
    const inDir = (...args: string[]): string =>
      execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@a.invalid", ...args], {
        cwd: dir,
        env: repo.env,
        encoding: "utf8",
      });
    inDir("commit", "--quiet", "--allow-empty", "--message", "base");
    const base = inDir("rev-parse", "HEAD").trim();
    writeFileSync(join(dir, "a.js"), "a();\n");
    inDir("add", "--all");
    inDir("commit", "--quiet", "--message", "change");
    same(repo, dir, base);
  });

  // Only a file system that folds letter case and Unicode forms, as macOS has by default, finds a directory by such a
  // name. A coverage report names it as the file system does, and pharn-guard compares the two.
  test.runIf(process.platform === "darwin").each([
    ["another letter case", "CAF\u00c9"],
    ["another Unicode form", "Cafe\u0301"],
  ])("a work tree named in %s is named as git finds it", (_, given) => {
    const { repo, base } = changed();
    repo.git("worktree", "add", "--quiet", "--detach", join(repo.stateHome, "Caf\u00e9"));
    same(repo, join(repo.stateHome, given), base);
  });

  // Nothing is checked out from the check's index, so a path git would not write is no danger there.
  test.each([
    ["core.protectNTFS", "git~1/f"],
    ["core.protectHFS", ".g\u200cit/f"],
  ])("a base that holds a path only %s = false lets in", (key, path) => {
    const { repo, base } = changed();
    repo.git("config", key, "false");
    const blob = repo.git("rev-parse", "HEAD:src/calc.js").trim();
    repo.git("update-index", "--add", "--cacheinfo", `100644,${blob},${path}`);
    repo.git("commit", "--quiet", "--message", "path");
    same(repo, repo.dir, base);
  });
});

// `git init` sets core.ignoreCase for the file system of the temporary directory, and the repository's can be set by a
// turn: on a work tree whose file system tells the two apart, a mark of the base would cover a file it does not name.
test("a mark covers only a path in its own letter case, whatever the file system or the repository says", () => {
  const repo = createFixtureRepo({ ".gitattributes": "dist/** -diff\n" });
  onTestFinished(repo.cleanup);
  const base = repo.git("rev-parse", "HEAD").trim();
  repo.git("config", "core.ignoreCase", "true");
  const blob = repo.git("rev-parse", "HEAD:.gitattributes").trim();
  for (const path of ["dist/a.js", "Other/a.js", "DIST/b.js"]) {
    repo.git("update-index", "--add", "--cacheinfo", `100644,${blob},${path}`);
  }
  repo.git("commit", "--quiet", "--message", "change");
  const counts = execFileSync("git", ["diff", "--numstat", `${base}...HEAD`], {
    cwd: repo.dir,
    env: made(repo.env, repo.dir).env,
    encoding: "utf8",
  });
  expect(counts.trim().split("\n").sort()).toEqual(["-\t-\tdist/a.js", "1\t0\tDIST/b.js", "1\t0\tOther/a.js"]);
});

// For a log entry git makes up an e-mail address, and looks the machine's name up on the network when it has no dot.
test("git keeps no log of HEAD there", () => {
  const { repo } = changed();
  expect(existsSync(join(made(repo.env, repo.dir).dir, "logs"))).toBe(false);
});

test("removes what it made, and leaves the repository's own configuration, HEAD and index as they were", () => {
  const { repo } = changed();
  const files = ["config", "HEAD", "index"].map((name) => join(repo.dir, ".git", name));
  const before = files.map((file) => readFileSync(file));
  const git = makeGitDir(repo.env, repo.dir, join(repo.dir, ".git"));
  expect(existsSync(git.dir)).toBe(true);
  git.remove();
  expect(existsSync(git.dir)).toBe(false);
  expect(files.map((file) => readFileSync(file))).toEqual(before);
});

test("throws with git's message outside a repository", () => {
  const { repo } = changed();
  mkdirSync(repo.stateHome, { recursive: true });
  expect(() => makeGitDir(repo.env, repo.stateHome, join(repo.dir, ".git"))).toThrow(/^git rev-parse: \S/);
});

test("throws with git's message when it cannot finish the directory, and removes what it made", () => {
  const { repo } = changed();
  const temp = join(repo.stateHome, "temp");
  mkdirSync(temp, { recursive: true });
  vi.stubEnv("TMPDIR", temp);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  makeGitDir(repo.env, repo.dir, join(repo.dir, ".git"));
  // The directory is made there: the fixture holds.
  expect(readdirSync(temp)).toHaveLength(1);
  // A commit the repository does not hold: git says its id, and cannot point HEAD at it.
  writeFileSync(join(repo.dir, ".git", "HEAD"), `${"1".repeat(40)}\n`);
  expect(() => makeGitDir(repo.env, repo.dir, join(repo.dir, ".git"))).toThrow(/^git update-ref: \S/);
  expect(readdirSync(temp)).toHaveLength(1);
});

// git finds the git directory a worktree shares through files in the work tree and in the worktree's git directory, and a
// turn can write both. Objects there could show the check other content under the ids the run's commits name.
describe("a git directory that the work tree's own files name, which a turn can write, is not read", () => {
  /** A repository, a git directory of its own that borrows the repository's objects, and an empty temporary directory. */
  const setup = (): { repo: FixtureRepo; own: string; temp: string } => {
    const { repo } = changed();
    const own = join(repo.stateHome, "own");
    repo.git("clone", "--quiet", "--no-checkout", "--shared", repo.dir, own);
    const temp = join(repo.stateHome, "temp");
    mkdirSync(temp, { recursive: true });
    vi.stubEnv("TMPDIR", temp);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    return { repo, own: join(own, ".git"), temp };
  };

  /** Expects the check's git directory of `cwd` to be refused, as read through `own`, with nothing made. */
  const refused = (repo: FixtureRepo, cwd: string, own: string, temp: string): void => {
    const repository = join(repo.dir, ".git");
    expect(() => makeGitDir(repo.env, cwd, repository)).toThrow(
      `git reads the work tree through the git directory ${JSON.stringify(realpathSync(own))}, ` +
        `not through the repository's, ${JSON.stringify(repository)}`,
    );
    expect(readdirSync(temp)).toEqual([]);
  };

  /** A linked worktree of the repository, which the check reads as it is: the fixture holds. */
  const linked = (repo: FixtureRepo): string => {
    const path = join(repo.stateHome, "linked");
    repo.git("worktree", "add", "--quiet", "--detach", path);
    makeGitDir(repo.env, path, join(repo.dir, ".git")).remove();
    return path;
  };

  test("a commondir in a linked worktree's git directory that names another: it throws, and makes nothing", () => {
    const { repo, own, temp } = setup();
    const path = linked(repo);
    writeFileSync(join(repo.dir, ".git", "worktrees", "linked", "commondir"), `${own}\n`);
    refused(repo, path, own, temp);
  });

  test("a .git file that names a git directory of its own", () => {
    const { repo, own, temp } = setup();
    const path = linked(repo);
    writeFileSync(join(path, ".git"), `gitdir: ${own}\n`);
    refused(repo, path, own, temp);
  });

  test("a commondir in the repository's own git directory, which git run in its main worktree follows", () => {
    const { repo, own, temp } = setup();
    writeFileSync(join(repo.dir, ".git", "commondir"), `${own}\n`);
    refused(repo, repo.dir, own, temp);
  });

  test("a repository that is not there", () => {
    const { repo, temp } = setup();
    const none = join(repo.stateHome, "none");
    expect(() => makeGitDir(repo.env, repo.dir, none)).toThrow(
      `git reads the work tree through the git directory ${JSON.stringify(realpathSync(join(repo.dir, ".git")))}, ` +
        `not through the repository's, ${JSON.stringify(none)}`,
    );
    expect(readdirSync(temp)).toEqual([]);
  });
});

test("reads the objects of the repository it is given, by whatever path names it", () => {
  const { repo, base } = changed();
  const before = read(repo.env, repo.dir, base);
  mkdirSync(repo.stateHome, { recursive: true });
  const link = join(repo.stateHome, "link");
  symlinkSync(join(repo.dir, ".git"), link);
  const git = makeGitDir(repo.env, repo.dir, link);
  onTestFinished(git.remove);

  expect(git.env.GIT_OBJECT_DIRECTORY).toBe(join(link, "objects"));
  expect(read(git.env, repo.dir, base)).toEqual(before);
});

/** The check's git directory of the work tree at `cwd`, read through a copy of the objects of `base` and HEAD. */
async function throughCopy(env: NodeJS.ProcessEnv, cwd: string, base: string): Promise<GitDir> {
  const read = await readThroughCopy(made(env, cwd), cwd, base);
  if ("mismatched" in read) throw new Error(`the copy names ${read.mismatched.join(", ")}`);
  if (read.missing.length > 0) throw new Error(`the copy lacks ${read.missing.join(", ")}`);
  return read.git;
}

describe("the check reads the run through a copy of its objects (CORE-1344)", () => {
  const same = async (repo: FixtureRepo, cwd: string, base: string): Promise<void> => {
    const git = await throughCopy(repo.env, cwd, base);
    expect(git.env.GIT_OBJECT_DIRECTORY).toBe(join(git.dir, "objects"));
    expect(read(git.env, cwd, base)).toEqual(read(repo.env, cwd, base));
  };

  test("pharn-guard's own reads give what they gave, in every kind of repository a run works in", async () => {
    const { repo, base } = changed();
    await same(repo, repo.dir, base);
    const path = join(repo.stateHome, "linked");
    repo.git("worktree", "add", "--quiet", "--detach", path);
    await same(repo, path, base);
    repo.git("commit", "--quiet", "--allow-empty", "--message", "one more");
    const shallow = join(repo.stateHome, "shallow");
    repo.git("clone", "--quiet", "--depth", "3", `file://${repo.dir}`, shallow);
    await same(repo, shallow, base);
    const tip = repo.git("rev-parse", "HEAD").trim();
    const cut = join(repo.stateHome, "cut");
    repo.git("clone", "--quiet", "--depth", "1", `file://${repo.dir}`, cut);
    await same(repo, cut, tip);
    const shared = join(repo.stateHome, "shared");
    repo.git("clone", "--quiet", "--shared", repo.dir, shared);
    await same(repo, shared, base);
    const dir = join(repo.stateHome, "sha256");
    repo.git("init", "--quiet", "--object-format=sha256", dir);
    const inDir = (...args: string[]): string =>
      execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@a.invalid", ...args], {
        cwd: dir,
        env: repo.env,
        encoding: "utf8",
      });
    inDir("commit", "--quiet", "--allow-empty", "--message", "base");
    const first = inDir("rev-parse", "HEAD").trim();
    writeFileSync(join(dir, "a.js"), "a();\n");
    inDir("add", "--all");
    inDir("commit", "--quiet", "--message", "change");
    await same(repo, dir, first);
  });

  /** A sparse partial clone of `changed()` with a commit of its own on HEAD, which lacks the blob of docs/a.md. */
  const sparseClone = (): {
    repo: FixtureRepo;
    clone: string;
    base: string;
    inClone: (...args: string[]) => string;
  } => {
    const { repo } = changed();
    mkdirSync(join(repo.dir, "docs"));
    writeFileSync(join(repo.dir, "docs", "a.md"), "a\n");
    repo.git("add", "--all");
    repo.git("commit", "--quiet", "--message", "docs");
    repo.git("config", "uploadpack.allowFilter", "true");
    const clone = join(repo.stateHome, "partial");
    repo.git("clone", "--quiet", "--filter=blob:none", "--sparse", `file://${repo.dir}`, clone);
    const inClone = (...args: string[]): string =>
      execFileSync("git", args, { cwd: clone, env: repo.env, encoding: "utf8" });
    inClone("sparse-checkout", "set", "src");
    const base = inClone("rev-parse", "HEAD").trim();
    writeFileSync(join(clone, "src", "calc.js"), "more();\n");
    inClone("-c", "user.name=a", "-c", "user.email=a@a.invalid", "commit", "--quiet", "--all", "--message", "change");
    return { repo, clone, base, inClone };
  };

  test("names the objects a sparse partial clone lacks, and fetches nothing for them", async () => {
    const { repo, clone, base, inClone } = sparseClone();
    const missing = (): string => inClone("rev-list", "--objects", "--missing=print", "HEAD", "--", "docs");
    const lacked = missing();
    expect(lacked).toMatch(/^\?/m);
    const read = await readThroughCopy(made(repo.env, clone), clone, base);
    expect("missing" in read && read.missing).toEqual([inClone("rev-parse", "HEAD:docs/a.md").trim()]);
    expect(missing()).toBe(lacked);
  });

  test("reads a sparse partial clone through the copy once every file is checked out", async () => {
    const { repo, clone, base, inClone } = sparseClone();
    // As `run` does: every file of the base, fetched from the clone's remote.
    inClone("sparse-checkout", "disable");
    expect(inClone("rev-list", "--objects", "--no-walk", "--missing=print", base, "HEAD")).not.toMatch(/^\?/m);
    await same(repo, clone, base);
  });

  test("names a blob of the base stored under another id", async () => {
    const { repo, base } = changed();
    const id = repo.git("rev-parse", `${base}:src/calc.js`).trim();
    const objects = join(repo.dir, ".git", "objects");
    execFileSync("node", [FORGE_OBJECT, objects, id], { input: repo.git("show", "HEAD:src/calc.js") });
    expect(await readThroughCopy(made(repo.env, repo.dir), repo.dir, base)).toEqual({ mismatched: [id] });
  });

  test("reads no commit before the base", async () => {
    const repo = createFixtureRepo({ "src/calc.js": CALC });
    onTestFinished(repo.cleanup);
    const root = repo.git("rev-parse", "HEAD").trim();
    repo.git("commit", "--quiet", "--allow-empty", "--message", "base");
    const base = repo.git("rev-parse", "HEAD").trim();
    writeFileSync(join(repo.dir, "src/calc.js"), `${CALC}mul();\n`);
    repo.git("commit", "--quiet", "--all", "--message", "change");
    const head = repo.git("rev-parse", "HEAD").trim();
    const { env } = await throughCopy(repo.env, repo.dir, base);
    const inCopy = (...args: string[]): string =>
      execFileSync("git", args, { cwd: repo.dir, env, encoding: "utf8", stdio: "pipe" });
    expect(inCopy("rev-list", "HEAD").split("\n").filter(Boolean)).toEqual([head, base]);
    expect(inCopy("merge-base", base, "HEAD").trim()).toBe(base);
    expect(() => inCopy("cat-file", "-e", root)).toThrow();
  });

  test("passes over a base that names no commit, which the check then says itself", async () => {
    const { repo } = changed();
    const git = made(repo.env, repo.dir);
    expect(await readThroughCopy(git, repo.dir, "0".repeat(40))).toEqual({ git, missing: [] });
  });

  test("throws, and gives back no git directory, when the git that resolves the base does not start or is killed", async () => {
    const { repo, base } = changed();
    const git = made(repo.env, repo.dir);
    const bin = join(repo.stateHome, "bin");
    mkdirSync(bin, { recursive: true });
    const none = join(repo.stateHome, "none");
    mkdirSync(none, { recursive: true });
    // A git that a signal ends, and a PATH that leads to no git at all.
    writeFileSync(join(bin, "git"), "#!/bin/sh\nkill -KILL $$\n", { mode: 0o755 });
    const killed = { ...git, env: { ...git.env, PATH: bin } };
    await expect(readThroughCopy(killed, repo.dir, base)).rejects.toThrow(/^git rev-parse: ended by SIGKILL$/);
    const gone = { ...git, env: { ...git.env, PATH: none } };
    await expect(readThroughCopy(gone, repo.dir, base)).rejects.toThrow(/^git rev-parse: .*ENOENT/);
  });
});
