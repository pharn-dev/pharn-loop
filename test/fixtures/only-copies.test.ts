// `onlyCopies`, against real repositories: the submodule commits a run's commits record whose only copy is in a
// repository that removing the run's worktree deletes, so `clean` keeps the run (CORE-1263). A submodule checked out in a
// run's worktree has its git directory under the worktree's own git directory, and a commit made there exists nowhere
// else until it is pushed.
import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

/**
 * A repository whose base records the submodule `lib` at the first of its origin's two commits, and a run's worktree on
 * its own branch with `lib` checked out, as the setup command does. The checkout's own `.git/modules/lib` stays as
 * `submodule add` made it.
 */
function withRun(): Run {
  const lib = createFixtureRepo({ file: "library\n" });
  onTestFinished(lib.cleanup);
  const repo = createFixtureRepo({ "README.md": "# app\n" });
  onTestFinished(repo.cleanup);
  repo.git(...FILE, "submodule", "add", "--quiet", lib.dir, "lib");
  repo.git("commit", "--quiet", "--message", "add the submodule");
  const git = createGit(repo.env);
  const base = git.head(repo.dir);
  const path = join(repo.stateHome, "worktrees", RUN);
  git.addWorktree(repo.dir, path, BRANCH, base);
  update(repo, path);
  return { repo, lib, git, base, path, admin: join(repo.dir, ".git", "worktrees", RUN) };
}

/** Checks out the submodules `path` records, at any depth. */
function update(repo: FixtureRepo, path: string): void {
  repo.git("-C", path, ...FILE, "submodule", "update", "--init", "--recursive", "--quiet");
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
function turn({ git, path }: Run): string {
  git.commitAll(path, "turn");
  return git.head(path);
}

describe("onlyCopies", () => {
  test("lists an agent's commit inside a checked-out submodule that the run's commit records", () => {
    const run = withRun();
    // The checkout's own copy of the submodule is not there, as after a clone without --recurse-submodules.
    rmSync(join(run.repo.dir, ".git", "modules"), { recursive: true, force: true });
    const commit = agentCommit(run.repo, join(run.path, "lib"), "new", "agent\n");
    const tip = turn(run);
    expect(run.repo.git("rev-parse", `${tip}:lib`).trim()).toBe(commit);

    expect(run.git.onlyCopies(run.repo.dir, { worktree: run.path, base: run.base, tips: [tip] })).toEqual([
      { path: "lib", commit, repository: join(run.admin, "modules", "lib"), checkout: join(run.path, "lib") },
    ]);
  });

  test("lists nothing when no commit the run records is new to its submodule", () => {
    const run = withRun();
    // Nothing committed in the submodule: the run records the base's gitlink.
    const same = turn(run);
    // Only a file changed.
    writeFileSync(join(run.path, "README.md"), "# app, changed\n");
    const file = turn(run);
    // The submodule moved to a commit its origin has, which the clone of it holds under a remote-tracking ref.
    writeFileSync(join(run.lib.dir, "file"), "library, next\n");
    run.lib.git("commit", "--quiet", "--all", "--message", "next");
    const next = run.lib.git("rev-parse", "HEAD").trim();
    run.repo.git("-C", join(run.path, "lib"), "fetch", "--quiet", "origin");
    run.repo.git("-C", join(run.path, "lib"), "checkout", "--quiet", next);
    const moved = turn(run);
    expect(run.repo.git("rev-parse", `${moved}:lib`).trim()).toBe(next);

    for (const tip of [same, file, moved]) {
      expect(run.git.onlyCopies(run.repo.dir, { worktree: run.path, base: run.base, tips: [tip] })).toEqual([]);
    }
  });

  test("lists nothing once the commit is pushed to the submodule's origin, or once the copy fetches it from there", () => {
    const run = withRun();
    const lib = join(run.path, "lib");
    const commit = agentCommit(run.repo, lib, "new", "agent\n");
    const request = { worktree: run.path, base: run.base, tips: [turn(run)] };

    // The origin takes it from the copy: the origin has it, but no remote-tracking ref of the copy says so yet.
    run.lib.git("fetch", "--quiet", lib, `${commit}:refs/heads/taken`);
    expect(run.git.onlyCopies(run.repo.dir, request).map((copy) => copy.commit)).toEqual([commit]);
    run.repo.git("-C", lib, "fetch", "--quiet", "origin");
    expect(run.git.onlyCopies(run.repo.dir, request)).toEqual([]);

    const other = agentCommit(run.repo, lib, "other", "agent\n");
    const later = { ...request, tips: [turn(run)] };
    expect(run.git.onlyCopies(run.repo.dir, later).map((copy) => copy.commit)).toEqual([other]);
    run.repo.git("-C", lib, "push", "--quiet", "origin", `${other}:refs/heads/x`);
    expect(run.git.onlyCopies(run.repo.dir, later)).toEqual([]);
  });

  test("lists nothing when the checkout's own repository of the submodule holds the commit under a ref", () => {
    const run = withRun();
    const commit = agentCommit(run.repo, join(run.path, "lib"), "new", "agent\n");
    const request = { worktree: run.path, base: run.base, tips: [turn(run)] };
    expect(run.git.onlyCopies(run.repo.dir, request)).toHaveLength(1);

    const own = join(run.repo.dir, ".git", "modules", "lib");
    run.repo.git("-C", join(run.path, "lib"), "push", "--quiet", own, `${commit}:refs/heads/kept`);
    expect(run.git.onlyCopies(run.repo.dir, request)).toEqual([]);
  });

  test("still lists the commit when the worktree's directory is gone, and the push it names works from there", () => {
    const run = withRun();
    const commit = agentCommit(run.repo, join(run.path, "lib"), "new", "agent\n");
    const request = { worktree: run.path, base: run.base, tips: [turn(run)] };
    renameSync(run.path, `${run.path}-moved`);
    const repository = join(run.admin, "modules", "lib");

    expect(run.git.onlyCopies(run.repo.dir, request)).toEqual([{ path: "lib", commit, repository, checkout: null }]);
    // The copy's core.worktree names a directory that is gone: git reads it by its git directory alone.
    execFileSync(
      "git",
      [`--git-dir=${repository}`, `--work-tree=${repository}`, "push", "--quiet", "origin", `${commit}:refs/heads/x`],
      { env: run.repo.env, stdio: "ignore" },
    );
    expect(run.git.onlyCopies(run.repo.dir, request)).toEqual([]);
  });

  test("lists a nested submodule's commit that its parent's commit records, until it is pushed too", () => {
    const vendor = createFixtureRepo({ "vendor.txt": "vendor\n" });
    onTestFinished(vendor.cleanup);
    const run = withRun();
    // `lib` itself records `vendor`, from a commit its origin has.
    run.lib.git(...FILE, "submodule", "add", "--quiet", vendor.dir, "vendor");
    run.lib.git("commit", "--quiet", "--message", "add vendor");
    const lib = join(run.path, "lib");
    run.repo.git("-C", lib, "fetch", "--quiet", "origin");
    run.repo.git("-C", lib, "checkout", "--quiet", "origin/main");
    turn(run);
    update(run.repo, run.path);
    const base = run.git.head(run.path);

    const inner = agentCommit(run.repo, join(lib, "vendor"), "new", "agent\n");
    // Its commit in `lib` records `vendor` at the new commit too.
    const outer = agentCommit(run.repo, lib, "new", "agent\n");
    expect(run.repo.git("-C", lib, "rev-parse", `${outer}:vendor`).trim()).toBe(inner);
    const request = { worktree: run.path, base, tips: [turn(run)] };
    run.repo.git("-C", lib, "push", "--quiet", "origin", `${outer}:refs/heads/x`);

    expect(run.git.onlyCopies(run.repo.dir, request)).toEqual([
      {
        path: "lib/vendor",
        commit: inner,
        repository: join(run.admin, "modules", "lib", "modules", "vendor"),
        checkout: join(lib, "vendor"),
      },
    ]);
    run.repo.git("-C", join(lib, "vendor"), "push", "--quiet", "origin", `${inner}:refs/heads/x`);
    expect(run.git.onlyCopies(run.repo.dir, request)).toEqual([]);
  });

  test("lists the commit of a repository the agent made inside the worktree", () => {
    const run = withRun();
    const embedded = join(run.path, "emb");
    mkdirSync(embedded);
    run.repo.git("-C", embedded, "init", "--quiet");
    const commit = agentCommit(run.repo, embedded, "file", "embedded\n");

    expect(run.git.onlyCopies(run.repo.dir, { worktree: run.path, base: run.base, tips: [turn(run)] })).toEqual([
      { path: "emb", commit, repository: join(embedded, ".git"), checkout: embedded },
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

  test("lists the commit when the submodule's configuration says to ignore it", () => {
    const run = withRun();
    run.repo.git("-C", run.path, "config", "-f", ".gitmodules", "submodule.lib.ignore", "all");
    const commit = agentCommit(run.repo, join(run.path, "lib"), "new", "agent\n");
    // `git add --all` passes over a submodule ignored as a whole: it is staged by its path.
    run.repo.git("-C", run.path, "add", "--force", ".gitmodules", "lib");
    const tip = turn(run);
    expect(run.repo.git("rev-parse", `${tip}:lib`).trim()).toBe(commit);

    expect(
      run.git.onlyCopies(run.repo.dir, { worktree: run.path, base: run.base, tips: [tip] }).map((copy) => copy.commit),
    ).toEqual([commit]);
  });

  test("finds the worktree's own git directory under another name, and recorded by a relative path", () => {
    const run = withRun();
    // The first run's own directory has the run id's name already, so git names this one's with a suffix.
    const path = join(run.repo.stateHome, "worktrees", "other", RUN);
    run.repo.git("-c", "worktree.useRelativePaths=true", "worktree", "add", "--quiet", "-b", "other", path, run.base);
    update(run.repo, path);
    const commit = agentCommit(run.repo, join(path, "lib"), "new", "agent\n");
    run.git.commitAll(path, "turn");

    const copies = run.git.onlyCopies(run.repo.dir, { worktree: path, base: run.base, tips: ["refs/heads/other"] });
    expect(copies.map((copy) => copy.commit)).toEqual([commit]);
    expect(copies[0]?.repository.startsWith(join(run.repo.dir, ".git", "worktrees", `${RUN}1`))).toBe(true);
  });

  test("throws with what git said when it cannot read a repository that may hold a copy", () => {
    const run = withRun();
    agentCommit(run.repo, join(run.path, "lib"), "new", "agent\n");
    const tip = turn(run);
    const junk = join(run.admin, "modules", "junk");
    mkdirSync(join(junk, "objects"), { recursive: true });
    writeFileSync(join(junk, "HEAD"), "not a ref\n");

    expect(() => run.git.onlyCopies(run.repo.dir, { worktree: run.path, base: run.base, tips: [tip] })).toThrow(
      `cannot read ${junk}: `,
    );
  });
});
