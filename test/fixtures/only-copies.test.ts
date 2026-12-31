// `onlyCopies`, against real repositories: the submodule commits a run's commits record whose only copy is in a
// repository that removing the run's worktree deletes, so `clean` keeps the run (CORE-1263). A submodule checked out in a
// run's worktree has its git directory under the worktree's own git directory, and a commit made there exists nowhere
// else until it is pushed.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { createGit } from "../../src/git.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";

const RUN = "20261211T103500123Z-a1b2c3";
const BRANCH = "pharn-loop/feature-a1b2c3";

/** Lets git clone a submodule from a local path, as a project's setup command does. */
const FILE = ["-c", "protocol.file.allow=always"];

interface Run {
  repo: FixtureRepo;
  /** The submodule's origin. */
  lib: FixtureRepo;
  git: ReturnType<typeof createGit>;
  base: string;
  /** The run's worktree, with `lib` checked out. */
  path: string;
  /** The worktree's own git directory, which removing the worktree deletes. */
  admin: string;
}

/** How `withRun` makes the run. */
interface RunOptions {
  /** Where the run's worktree goes, from the state home. */
  at?: (stateHome: string) => string;
  /** git options for the setup's `submodule update`, as `-c` settings. */
  config?: readonly string[];
  /** Checks `lib` out as a shallow clone of its origin's default branch, as `submodule update --depth 1` does. */
  shallow?: boolean;
}

/**
 * A repository whose base records the submodule `lib` at the first of its origin's two commits, and a run's worktree on
 * its own branch with `lib` checked out, as the setup command does. The checkout's own `.git/modules/lib` stays as
 * `submodule add` made it.
 */
function withRun({ at, config = [], shallow = false }: RunOptions = {}): Run {
  const lib = createFixtureRepo({ file: "library\n" });
  onTestFinished(lib.cleanup);
  const repo = createFixtureRepo({ "README.md": "# app\n" });
  onTestFinished(repo.cleanup);
  repo.git(...FILE, "submodule", "add", "--quiet", lib.dir, "lib");
  repo.git("commit", "--quiet", "--message", "add the submodule");
  // git clones a local path in full whatever the depth asked: a file:// URL is cloned as a remote is.
  if (shallow) repo.git("config", "submodule.lib.url", `file://${lib.dir}`);
  const git = createGit(repo.env);
  const base = git.head(repo.dir);
  const path = at?.(repo.stateHome) ?? join(repo.stateHome, "worktrees", RUN);
  git.addWorktree(repo.dir, path, BRANCH, base);
  update(repo, path, [...config, ...FILE], shallow ? ["--depth", "1"] : []);
  return { repo, lib, git, base, path, admin: join(repo.dir, ".git", "worktrees", RUN) };
}

/** Checks out the submodules `path` records, at any depth, with git's `options` and `submodule update`'s `extra`. */
function update(
  repo: FixtureRepo,
  path: string,
  options: readonly string[] = FILE,
  extra: readonly string[] = [],
): void {
  repo.git("-C", path, ...options, "submodule", "update", "--init", "--recursive", "--quiet", ...extra);
}

/** Every file and directory under `dir`, each with the time it last changed. */
function modified(dir: string): Map<string, number> {
  const times = new Map<string, number>();
  for (const entry of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    times.set(entry, statSync(join(dir, entry)).mtimeMs);
  }
  return times;
}

/** Commits `content` as `file` in the repository at `dir`, as an agent does, and returns the commit. */
function agentCommit(repo: FixtureRepo, dir: string, file: string, content: string): string {
  writeFileSync(join(dir, file), content);
  repo.git("-C", dir, "add", "--all");
  repo.git(
    "-C",
    dir,
    "-c",
    "user.name=agent",
    "-c",
    "user.email=agent@example.invalid",
    "commit",
    "--quiet",
    "-m",
    file,
  );
  return repo.git("-C", dir, "rev-parse", "HEAD").trim();
}

/** Commits what the run's worktree holds, as the driver does after a turn, and returns the commit. */
async function turn({ git, path }: Run): Promise<string> {
  await git.commitAll(path, "turn");
  return git.head(path);
}

describe("onlyCopies", () => {
  test("lists an agent's commit inside a checked-out submodule that the run's commit records", async () => {
    const run = withRun();
    // The checkout's own copy of the submodule is not there, as after a clone without --recurse-submodules.
    rmSync(join(run.repo.dir, ".git", "modules"), { recursive: true, force: true });
    const commit = agentCommit(run.repo, join(run.path, "lib"), "new", "agent\n");
    const tip = await turn(run);
    expect(run.repo.git("rev-parse", `${tip}:lib`).trim()).toBe(commit);

    expect(run.git.onlyCopies(run.repo.dir, { worktree: run.path, base: run.base, tips: [tip] })).toEqual([
      {
        path: "lib",
        commit,
        repository: join(run.admin, "modules", "lib"),
        checkout: join(run.path, "lib"),
        remotes: ["origin"],
      },
    ]);
  });

  test("lists nothing when no commit the run records is new to its submodule", async () => {
    const run = withRun();
    // Nothing committed in the submodule: the run records the base's gitlink.
    const same = await turn(run);
    // Only a file changed.
    writeFileSync(join(run.path, "README.md"), "# app, changed\n");
    const file = await turn(run);
    // The submodule moved to a commit its origin has, which the clone of it holds under a remote-tracking ref.
    writeFileSync(join(run.lib.dir, "file"), "library, next\n");
    run.lib.git("commit", "--quiet", "--all", "--message", "next");
    const next = run.lib.git("rev-parse", "HEAD").trim();
    run.repo.git("-C", join(run.path, "lib"), "fetch", "--quiet", "origin");
    run.repo.git("-C", join(run.path, "lib"), "checkout", "--quiet", next);
    const moved = await turn(run);
    expect(run.repo.git("rev-parse", `${moved}:lib`).trim()).toBe(next);

    for (const tip of [same, file, moved]) {
      expect(run.git.onlyCopies(run.repo.dir, { worktree: run.path, base: run.base, tips: [tip] })).toEqual([]);
    }
  });

  test("lists nothing once the commit is pushed to the submodule's origin, or once the copy fetches it from there", async () => {
    const run = withRun();
    const lib = join(run.path, "lib");
    const commit = agentCommit(run.repo, lib, "new", "agent\n");
    const request = { worktree: run.path, base: run.base, tips: [await turn(run)] };

    // The origin takes it from the copy: the origin has it, but no remote-tracking ref of the copy says so yet.
    run.lib.git("fetch", "--quiet", lib, `${commit}:refs/heads/taken`);
    expect(run.git.onlyCopies(run.repo.dir, request).map((copy) => copy.commit)).toEqual([commit]);
    run.repo.git("-C", lib, "fetch", "--quiet", "origin");
    expect(run.git.onlyCopies(run.repo.dir, request)).toEqual([]);

    const other = agentCommit(run.repo, lib, "other", "agent\n");
    const later = { ...request, tips: [await turn(run)] };
    expect(run.git.onlyCopies(run.repo.dir, later).map((copy) => copy.commit)).toEqual([other]);
    run.repo.git("-C", lib, "push", "--quiet", "origin", `${other}:refs/heads/x`);
    expect(run.git.onlyCopies(run.repo.dir, later)).toEqual([]);
  });

  test("lists nothing when the checkout's own repository of the submodule holds the commit under a ref", async () => {
    const run = withRun();
    const commit = agentCommit(run.repo, join(run.path, "lib"), "new", "agent\n");
    const request = { worktree: run.path, base: run.base, tips: [await turn(run)] };
    expect(run.git.onlyCopies(run.repo.dir, request)).toHaveLength(1);

    const own = join(run.repo.dir, ".git", "modules", "lib");
    run.repo.git("-C", join(run.path, "lib"), "push", "--quiet", own, `${commit}:refs/heads/kept`);
    expect(run.git.onlyCopies(run.repo.dir, request)).toEqual([]);
  });

  test("still lists the commit when the worktree's directory is gone, and the push it names works from there", async () => {
    const run = withRun();
    const commit = agentCommit(run.repo, join(run.path, "lib"), "new", "agent\n");
    const request = { worktree: run.path, base: run.base, tips: [await turn(run)] };
    renameSync(run.path, `${run.path}-moved`);
    const repository = join(run.admin, "modules", "lib");

    expect(run.git.onlyCopies(run.repo.dir, request)).toEqual([
      { path: "lib", commit, repository, checkout: null, remotes: ["origin"] },
    ]);
    // The copy's core.worktree names a directory that is gone: git reads it by its git directory alone.
    execFileSync(
      "git",
      [
        `--git-dir=${repository}`,
        `--work-tree=${repository}`,
        "push",
        "--quiet",
        "--",
        "origin",
        `${commit}:refs/heads/x`,
      ],
      { env: run.repo.env, stdio: "ignore" },
    );
    expect(run.git.onlyCopies(run.repo.dir, request)).toEqual([]);
  });

  test("lists a nested submodule's commit that its parent's commit records, until it is pushed too", async () => {
    const vendor = createFixtureRepo({ "vendor.txt": "vendor\n" });
    onTestFinished(vendor.cleanup);
    const run = withRun();
    // `lib` itself records `vendor`, from a commit its origin has.
    run.lib.git(...FILE, "submodule", "add", "--quiet", vendor.dir, "vendor");
    run.lib.git("commit", "--quiet", "--message", "add vendor");
    const lib = join(run.path, "lib");
    run.repo.git("-C", lib, "fetch", "--quiet", "origin");
    run.repo.git("-C", lib, "checkout", "--quiet", "origin/main");
    await turn(run);
    update(run.repo, run.path);
    const base = run.git.head(run.path);

    const inner = agentCommit(run.repo, join(lib, "vendor"), "new", "agent\n");
    // Its commit in `lib` records `vendor` at the new commit too.
    const outer = agentCommit(run.repo, lib, "new", "agent\n");
    expect(run.repo.git("-C", lib, "rev-parse", `${outer}:vendor`).trim()).toBe(inner);
    const request = { worktree: run.path, base, tips: [await turn(run)] };
    run.repo.git("-C", lib, "push", "--quiet", "origin", `${outer}:refs/heads/x`);

    expect(run.git.onlyCopies(run.repo.dir, request)).toEqual([
      {
        path: "lib/vendor",
        commit: inner,
        repository: join(run.admin, "modules", "lib", "modules", "vendor"),
        checkout: join(lib, "vendor"),
        remotes: ["origin"],
      },
    ]);
    run.repo.git("-C", join(lib, "vendor"), "push", "--quiet", "origin", `${inner}:refs/heads/x`);
    expect(run.git.onlyCopies(run.repo.dir, request)).toEqual([]);
  });

  test("lists the commit of a repository the agent made inside the worktree", async () => {
    const run = withRun();
    const embedded = join(run.path, "emb");
    mkdirSync(embedded);
    run.repo.git("-C", embedded, "init", "--quiet");
    const commit = agentCommit(run.repo, embedded, "file", "embedded\n");

    expect(run.git.onlyCopies(run.repo.dir, { worktree: run.path, base: run.base, tips: [await turn(run)] })).toEqual([
      { path: "emb", commit, repository: join(embedded, ".git"), checkout: embedded, remotes: [] },
    ]);
  });

  test("passes over a commit no repository of the run holds, and a tip that names no commit", () => {
    const run = withRun();
    const absent = "1".repeat(run.base.length);
    run.repo.git("-C", run.path, "update-index", "--cacheinfo", `160000,${absent},lib`);
    run.repo.git("-C", run.path, "commit", "--quiet", "--message", "absent");
    const tip = run.git.head(run.path);
    expect(run.repo.git("rev-parse", `${tip}:lib`).trim()).toBe(absent);

    expect(
      run.git.onlyCopies(run.repo.dir, { worktree: run.path, base: run.base, tips: [tip, "refs/heads/gone"] }),
    ).toEqual([]);
  });

  test("lists the commit when the submodule's configuration says to ignore it", async () => {
    const run = withRun();
    run.repo.git("-C", run.path, "config", "-f", ".gitmodules", "submodule.lib.ignore", "all");
    const commit = agentCommit(run.repo, join(run.path, "lib"), "new", "agent\n");
    // `git add --all` passes over a submodule ignored as a whole: it is staged by its path.
    run.repo.git("-C", run.path, "add", "--force", ".gitmodules", "lib");
    const tip = await turn(run);
    expect(run.repo.git("rev-parse", `${tip}:lib`).trim()).toBe(commit);

    expect(
      run.git.onlyCopies(run.repo.dir, { worktree: run.path, base: run.base, tips: [tip] }).map((copy) => copy.commit),
    ).toEqual([commit]);
  });

  test("finds the worktree's own git directory under another name, and recorded by a relative path", async () => {
    const run = withRun();
    // The first run's own directory has the run id's name already, so git names this one's with a suffix.
    const path = join(run.repo.stateHome, "worktrees", "other", RUN);
    run.repo.git("-c", "worktree.useRelativePaths=true", "worktree", "add", "--quiet", "-b", "other", path, run.base);
    update(run.repo, path);
    const commit = agentCommit(run.repo, join(path, "lib"), "new", "agent\n");
    await run.git.commitAll(path, "turn");

    const copies = run.git.onlyCopies(run.repo.dir, { worktree: path, base: run.base, tips: ["refs/heads/other"] });
    expect(copies.map((copy) => copy.commit)).toEqual([commit]);
    expect(copies[0]?.repository.startsWith(join(run.repo.dir, ".git", "worktrees", `${RUN}1`))).toBe(true);
  });

  test("throws with what git said when it cannot read a repository that may hold a copy", async () => {
    const run = withRun();
    agentCommit(run.repo, join(run.path, "lib"), "new", "agent\n");
    const tip = await turn(run);
    const junk = join(run.admin, "modules", 'ju"nk\u009b');
    mkdirSync(join(junk, "objects"), { recursive: true });
    writeFileSync(join(junk, "HEAD"), "not a ref\n");
    // With no checkout to read first, every repository under the worktree's own git directory is read.
    renameSync(run.path, `${run.path}-moved`);

    expect(() => run.git.onlyCopies(run.repo.dir, { worktree: run.path, base: run.base, tips: [tip] })).toThrow(
      `cannot read ${JSON.stringify(junk)}: `,
    );
  });

  test("throws when git cannot compare two commits of a copy, and quotes its path", async () => {
    const run = withRun();
    const commit = agentCommit(run.repo, join(run.path, "lib"), "new", "agent\n");
    const tip = await turn(run);
    const tree = run.repo.git("-C", join(run.path, "lib"), "rev-parse", "HEAD^{tree}").trim();
    const copy = join(run.admin, "modules", 'li"b\u009b');
    renameSync(join(run.admin, "modules", "lib"), copy);
    renameSync(run.path, `${run.path}-moved`);
    // The copy still holds the commit, and lacks its tree.
    rmSync(join(copy, "objects", tree.slice(0, 2), tree.slice(2)));

    const before = run.repo.git("rev-parse", `${run.base}:lib`).trim();
    expect(() => run.git.onlyCopies(run.repo.dir, { worktree: run.path, base: run.base, tips: [tip] })).toThrow(
      `cannot compare ${before} with ${commit} in ${JSON.stringify(copy)}: `,
    );
  });

  test("throws when git cannot read a checkout, and quotes its path", () => {
    const run = withRun();
    const name = 'su"b\u009b';
    const absent = "1".repeat(run.base.length);
    run.repo.git("-C", run.path, "update-index", "--add", "--cacheinfo", `160000,${absent},${name}`);
    run.repo.git("-C", run.path, "commit", "--quiet", "--message", "a submodule");
    const tip = run.git.head(run.path);
    mkdirSync(join(run.path, name));
    writeFileSync(join(run.path, name, ".git"), "gitdir: gone\n");

    expect(() => run.git.onlyCopies(run.repo.dir, { worktree: run.path, base: run.base, tips: [tip] })).toThrow(
      `cannot read ${JSON.stringify(join(run.path, name))}: `,
    );
  });

  // CORE-1270: `sub-café` with its é written in Latin-1, a name Linux takes and macOS refuses on disk. Node reads such a
  // path, or such a directory's name, as another one, so a copy at it could go unseen: clean keeps the run instead.
  test("throws when the path of a submodule a tip records is not UTF-8", () => {
    const run = withRun();
    const commit = agentCommit(run.repo, join(run.path, "lib"), "new", "agent\n");
    // In the index only, recording the agent's commit: no file is needed, so this runs on every file system.
    const entry = Buffer.concat([
      Buffer.from(`160000 ${commit}\t`),
      Buffer.from("sub-café", "latin1"),
      Buffer.from("\n"),
    ]);
    execFileSync("git", ["update-index", "--add", "--index-info"], { cwd: run.path, env: run.repo.env, input: entry });
    // Committed from the index, as `git add --all` would stage the absent directory as removed.
    run.repo.git("-C", run.path, "commit", "--quiet", "--message", "a submodule at a Latin-1 path");
    const tip = run.git.head(run.path);

    expect(() => run.git.onlyCopies(run.repo.dir, { worktree: run.path, base: run.base, tips: [tip] })).toThrow(
      `cannot read ${JSON.stringify(run.repo.dir)}: the path of a submodule ${tip} records is not UTF-8`,
    );
  });

  test.runIf(process.platform === "linux")(
    "throws when a repository's name under the worktree's own git directory is not UTF-8",
    async () => {
      const run = withRun();
      agentCommit(run.repo, join(run.path, "lib"), "new", "agent\n");
      const tip = await turn(run);
      const modules = join(run.admin, "modules");
      // Linux takes the name; a copy in it would not be found by the name Node reads.
      renameSync(join(modules, "lib"), Buffer.concat([Buffer.from(`${modules}/`), Buffer.from("lib-é", "latin1")]));
      renameSync(run.path, `${run.path}-moved`);

      expect(() => run.git.onlyCopies(run.repo.dir, { worktree: run.path, base: run.base, tips: [tip] })).toThrow(
        `cannot read ${JSON.stringify(modules)}: the name of a directory in it is not UTF-8`,
      );
    },
  );

  test("reads a partial clone's copy without fetching", async () => {
    const run = withRun();
    // The checkout's own copy of `lib` is a partial clone: a read of an object it lacks would fetch it from its origin.
    const own = join(run.repo.dir, ".git", "modules", "lib");
    const marker = join(run.repo.stateHome, "fetched");
    const uploadPack = join(run.repo.stateHome, "upload-pack.sh");
    writeFileSync(uploadPack, `#!/bin/sh\ntouch '${marker}'\nexec git-upload-pack "$@"\n`, { mode: 0o755 });
    for (const [key, value] of [
      ["core.repositoryformatversion", "1"],
      ["extensions.partialClone", "origin"],
      ["remote.origin.promisor", "true"],
      ["remote.origin.uploadpack", uploadPack],
    ]) {
      run.repo.git("--git-dir", own, "config", key ?? "", value ?? "");
    }
    const commit = agentCommit(run.repo, join(run.path, "lib"), "new", "agent\n");
    const request = { worktree: run.path, base: run.base, tips: [await turn(run)] };
    const before = modified(join(own, "objects"));

    expect(run.git.onlyCopies(run.repo.dir, request).map((copy) => copy.commit)).toEqual([commit]);
    expect(existsSync(marker)).toBe(false);
    expect(modified(join(own, "objects"))).toEqual(before);
  });

  test("lists a shallow copy's commit until a remote-tracking ref of it reaches the commit", async () => {
    const run = withRun({ shallow: true });
    const lib = join(run.path, "lib");
    expect(run.repo.git("-C", lib, "rev-parse", "--is-shallow-repository").trim()).toBe("true");
    const commit = agentCommit(run.repo, lib, "new", "agent\n");
    const request = { worktree: run.path, base: run.base, tips: [await turn(run)] };

    // It tracks its origin's default branch only, so the push leaves its remote-tracking refs as they are.
    run.repo.git("-C", lib, "push", "--quiet", "origin", `${commit}:refs/heads/${BRANCH}`);
    expect(run.lib.git("rev-parse", `refs/heads/${BRANCH}`).trim()).toBe(commit);
    expect(run.git.onlyCopies(run.repo.dir, request).map((copy) => copy.commit)).toEqual([commit]);
    run.repo.git("-C", lib, "fetch", "--quiet", "origin", `refs/heads/${BRANCH}:refs/remotes/origin/${BRANCH}`);
    expect(run.git.onlyCopies(run.repo.dir, request)).toEqual([]);
  });

  test("names the copy's remote by the name its clone gave it", async () => {
    const run = withRun({ config: ["-c", "clone.defaultRemoteName=upstream"] });
    const commit = agentCommit(run.repo, join(run.path, "lib"), "new", "agent\n");

    expect(run.git.onlyCopies(run.repo.dir, { worktree: run.path, base: run.base, tips: [await turn(run)] })).toEqual([
      {
        path: "lib",
        commit,
        repository: join(run.admin, "modules", "lib"),
        checkout: join(run.path, "lib"),
        remotes: ["upstream"],
      },
    ]);
  });

  test("lists every remote of a copy with several and none named origin, and the push and fetch to the first work", async () => {
    const run = withRun({ config: ["-c", "clone.defaultRemoteName=upstream"] });
    const lib = join(run.path, "lib");
    const commit = agentCommit(run.repo, lib, "new", "agent\n");
    const fork = createFixtureRepo({ file: "fork\n" });
    onTestFinished(fork.cleanup);
    run.repo.git("-C", lib, "remote", "add", "fork", fork.dir);
    const request = { worktree: run.path, base: run.base, tips: [await turn(run)] };

    expect(run.git.onlyCopies(run.repo.dir, request)).toEqual([
      {
        path: "lib",
        commit,
        repository: join(run.admin, "modules", "lib"),
        checkout: lib,
        remotes: ["fork", "upstream"],
      },
    ]);
    // The push and the fetch `clean` names for it: to the first remote, with `--` before it.
    run.repo.git("-C", lib, "push", "--quiet", "--", "fork", `${commit}:refs/heads/${BRANCH}`);
    run.repo.git("-C", lib, "fetch", "--quiet", "--", "fork", `refs/heads/${BRANCH}:refs/remotes/fork/${BRANCH}`);
    expect(run.git.onlyCopies(run.repo.dir, request)).toEqual([]);
  });

  test("finds the worktree's own git directory when a symbolic link above it no longer leads there", async () => {
    const run = withRun({
      at: (stateHome) => {
        mkdirSync(join(stateHome, "real"));
        symlinkSync(join(stateHome, "real"), join(stateHome, "link"));
        return join(stateHome, "link", RUN);
      },
    });
    const commit = agentCommit(run.repo, join(run.path, "lib"), "new", "agent\n");
    const request = { worktree: run.path, base: run.base, tips: [await turn(run)] };
    renameSync(join(run.repo.stateHome, "real"), join(run.repo.stateHome, "renamed"));
    expect(existsSync(run.path)).toBe(false);

    expect(run.git.onlyCopies(run.repo.dir, request)).toEqual([
      { path: "lib", commit, repository: join(run.admin, "modules", "lib"), checkout: null, remotes: ["origin"] },
    ]);
  });

  test("reads the checked-out copy first, so a commit costs a few reads however many submodules there are", async () => {
    const lib = createFixtureRepo({ file: "library\n" });
    onTestFinished(lib.cleanup);
    const repo = createFixtureRepo({ "README.md": "# app\n" });
    onTestFinished(repo.cleanup);
    const names = Array.from({ length: 12 }, (_, i) => `lib${i}`);
    for (const name of names) repo.git(...FILE, "submodule", "add", "--quiet", lib.dir, name);
    repo.git("commit", "--quiet", "--message", "add the submodules");
    const git = createGit(repo.env);
    const base = git.head(repo.dir);
    const path = join(repo.stateHome, "worktrees", RUN);
    git.addWorktree(repo.dir, path, BRANCH, base);
    update(repo, path);
    const commit = agentCommit(repo, join(path, "lib5"), "new", "agent\n");
    await git.commitAll(path, "turn");
    const tip = git.head(path);
    const trace = join(repo.stateHome, "trace");

    const traced = createGit({ ...repo.env, GIT_TRACE: trace });
    expect(traced.onlyCopies(repo.dir, { worktree: path, base, tips: [tip] }).map((copy) => copy.path)).toEqual([
      "lib5",
    ]);
    expect(commit).toMatch(/^[0-9a-f]+$/);
    const reads = readFileSync(trace, "utf8")
      .split("\n")
      .filter((line) => line.includes("rev-parse --verify"));
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.length).toBeLessThanOrEqual(6);
  });

  test("reads the run's repositories with none of the object directories the environment names", async () => {
    const run = withRun();
    const commit = agentCommit(run.repo, join(run.path, "lib"), "new", "agent\n");
    const tip = await turn(run);
    const elsewhere = createGit({ ...run.repo.env, GIT_OBJECT_DIRECTORY: join(run.lib.dir, ".git", "objects") });

    expect(
      elsewhere
        .onlyCopies(run.repo.dir, { worktree: run.path, base: run.base, tips: [tip] })
        .map((copy) => copy.commit),
    ).toEqual([commit]);
  });

  // Root reads every file whatever its mode, so the unreadable record cannot be made there.
  test.skipIf(process.getuid?.() === 0)("throws when a record of a worktree cannot be read", async () => {
    const run = withRun();
    agentCommit(run.repo, join(run.path, "lib"), "new", "agent\n");
    const tip = await turn(run);
    renameSync(run.path, `${run.path}-moved`);
    const record = join(run.admin, "gitdir");
    chmodSync(record, 0o000);
    onTestFinished(() => chmodSync(record, 0o644));

    expect(() => run.git.onlyCopies(run.repo.dir, { worktree: run.path, base: run.base, tips: [tip] })).toThrow(
      `cannot read ${JSON.stringify(record)}: `,
    );
  });

  test("throws when a repository of the run is deeper than it reads", async () => {
    const run = withRun();
    const name = Array.from({ length: 40 }, (_, i) => `d${i}`).join("/");
    run.repo.git("-C", run.path, ...FILE, "submodule", "add", "--quiet", "--name", name, run.lib.dir, "deep");
    agentCommit(run.repo, join(run.path, "deep"), "new", "agent\n");
    const tip = await turn(run);
    expect(existsSync(join(run.admin, "modules", ...name.split("/"), "HEAD"))).toBe(true);
    renameSync(run.path, `${run.path}-moved`);

    expect(() => run.git.onlyCopies(run.repo.dir, { worktree: run.path, base: run.base, tips: [tip] })).toThrow(
      '": it is more than ',
    );
  });

  test("throws when the submodules of a copy are nested deeper than it reads, and quotes its path", () => {
    const run = withRun();
    const lib = join(run.path, "lib");
    // 33 commits, each but the first with the one before it as its submodule `s`: one copy holds them all.
    const chain = Array.from({ length: 33 }, (_, i) => {
      const link = i === 0 ? "" : `M 160000 :${i} s\n`;
      return `commit refs/heads/deep\nmark :${i + 1}\ncommitter a <a@example.invalid> 0 +0000\ndata 0\n${link}\n`;
    });
    execFileSync("git", ["fast-import", "--quiet"], { cwd: lib, env: run.repo.env, input: chain.join("") });
    const deep = run.repo.git("-C", lib, "rev-parse", "deep").trim();
    run.repo.git("-C", run.path, "update-index", "--cacheinfo", `160000,${deep},lib`);
    run.repo.git("-C", run.path, "commit", "--quiet", "--message", "deep");
    const tip = run.git.head(run.path);
    const copy = join(run.admin, "modules", 'li"b\u009b');
    renameSync(join(run.admin, "modules", "lib"), copy);
    renameSync(run.path, `${run.path}-moved`);

    expect(() => run.git.onlyCopies(run.repo.dir, { worktree: run.path, base: run.base, tips: [tip] })).toThrow(
      `cannot read ${JSON.stringify(copy)}: its submodules are nested more than 32 levels deep`,
    );
  });

  test("lists a repository inside the worktree nested in a checkout whose git directory is elsewhere", async () => {
    const run = withRun();
    const lib = join(run.path, "lib");
    // `lib` is checked out with its git directory outside the worktree, so removing the worktree leaves it.
    rmSync(lib, { recursive: true, force: true });
    const outside = join(run.repo.stateHome, "lib.git");
    run.repo.git("clone", "--quiet", "--separate-git-dir", outside, run.lib.dir, lib);
    const inner = join(lib, "inner");
    mkdirSync(inner);
    run.repo.git("-C", inner, "init", "--quiet");
    const commit = agentCommit(run.repo, inner, "file", "inner\n");
    agentCommit(run.repo, lib, "outer", "outer\n");
    expect(run.repo.git("-C", lib, "rev-parse", "HEAD:inner").trim()).toBe(commit);

    expect(run.git.onlyCopies(run.repo.dir, { worktree: run.path, base: run.base, tips: [await turn(run)] })).toEqual([
      { path: "lib/inner", commit, repository: join(inner, ".git"), checkout: inner, remotes: [] },
    ]);
  });

  test("does not count the checkout's own repository when it reads the commit from the run's copy", async () => {
    const run = withRun();
    const commit = agentCommit(run.repo, join(run.path, "lib"), "new", "agent\n");
    const request = { worktree: run.path, base: run.base, tips: [await turn(run)] };
    const own = join(run.repo.dir, ".git", "modules", "lib");
    // It borrows the objects of the run's copy, which removing the worktree deletes, and keeps the commit under a ref.
    writeFileSync(join(own, "objects", "info", "alternates"), `${join(run.admin, "modules", "lib", "objects")}\n`);
    run.repo.git("--git-dir", own, "update-ref", "refs/heads/kept", commit);

    expect(run.git.onlyCopies(run.repo.dir, request).map((copy) => copy.commit)).toEqual([commit]);
  });

  test("does not count the checkout's own repository when its alternates entry is a symbolic link to the run's copy", async () => {
    const run = withRun();
    const commit = agentCommit(run.repo, join(run.path, "lib"), "new", "agent\n");
    const request = { worktree: run.path, base: run.base, tips: [await turn(run)] };
    const own = join(run.repo.dir, ".git", "modules", "lib");
    // The entry names a link outside the worktree; the objects it leads to are the run's copy's, which go with it.
    const link = join(run.repo.stateHome, "borrowed");
    symlinkSync(join(run.admin, "modules", "lib", "objects"), link);
    writeFileSync(join(own, "objects", "info", "alternates"), `${link}\n`);
    run.repo.git("--git-dir", own, "update-ref", "refs/heads/kept", commit);
    expect(run.repo.git("--git-dir", own, "cat-file", "-t", commit).trim()).toBe("commit");

    expect(run.git.onlyCopies(run.repo.dir, request).map((copy) => copy.commit)).toEqual([commit]);
  });

  test("throws when an alternates file it follows holds a quoted entry, which git reads and it does not", async () => {
    const run = withRun();
    const commit = agentCommit(run.repo, join(run.path, "lib"), "new", "agent\n");
    const request = { worktree: run.path, base: run.base, tips: [await turn(run)] };
    const own = join(run.repo.dir, ".git", "modules", "lib");
    const copy = join(run.admin, "modules", "lib", "objects");
    // git decodes a C-quoted entry: the checkout's own repository borrows the run's copy's objects through it.
    writeFileSync(join(own, "objects", "info", "alternates"), `"${copy}"\n`);
    run.repo.git("--git-dir", own, "update-ref", "refs/heads/kept", commit);
    expect(run.repo.git("--git-dir", own, "cat-file", "-t", commit).trim()).toBe("commit");

    expect(() => run.git.onlyCopies(run.repo.dir, request)).toThrow(
      `cannot read the alternates of ${JSON.stringify(own)}: ${JSON.stringify(join(own, "objects", "info", "alternates"))} holds a quoted entry`,
    );

    // Followed from one alternates file to the next, a quoted entry further on throws too.
    const middle = join(run.repo.stateHome, "middle.git");
    run.repo.git("init", "--quiet", "--bare", middle);
    writeFileSync(join(own, "objects", "info", "alternates"), `${join(middle, "objects")}\n`);
    writeFileSync(join(middle, "objects", "info", "alternates"), `"${copy}"\n`);
    expect(run.repo.git("--git-dir", own, "cat-file", "-t", commit).trim()).toBe("commit");
    expect(() => run.git.onlyCopies(run.repo.dir, request)).toThrow(
      `cannot read the alternates of ${JSON.stringify(own)}: ${JSON.stringify(join(middle, "objects", "info", "alternates"))} holds a quoted entry`,
    );
  });

  test("does not count the checkout's own repository whose detached HEAD alone has the commit", async () => {
    const run = withRun();
    const commit = agentCommit(run.repo, join(run.path, "lib"), "new", "agent\n");
    const request = { worktree: run.path, base: run.base, tips: [await turn(run)] };
    const checkout = join(run.repo.dir, "lib");
    run.repo.git("-C", checkout, "fetch", "--quiet", join(run.path, "lib"), "HEAD");
    run.repo.git("-C", checkout, "checkout", "--quiet", "--detach", commit);

    expect(run.git.onlyCopies(run.repo.dir, request).map((copy) => copy.commit)).toEqual([commit]);
    run.repo.git("-C", checkout, "branch", "kept", commit);
    expect(run.git.onlyCopies(run.repo.dir, request)).toEqual([]);
  });
});
