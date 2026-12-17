// Where a run's worktree may go: never inside the checkout, the main worktree or the git directory, however the path
// reaches there (CORE-1241). That `run` refuses such a place before it makes anything is in test/driver/worktree.test.ts.
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { createGit } from "../../src/git.js";
import { placeRefusal } from "../../src/worktree-path.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";

const TAIL = ["pharn-loop", "worktrees", "repo-0123abcd", "20261211T103500123Z-a1b2c3"];

function newRepo(): FixtureRepo {
  const repo = createFixtureRepo();
  onTestFinished(repo.cleanup);
  return repo;
}

/** Why `run` in `checkout` would not put a worktree under the state home `home`, or null when it would. */
function refusal(repo: FixtureRepo, home: string, checkout = repo.dir): string | null {
  const gitDir = createGit(repo.env).commonDir(checkout);
  return placeRefusal({ XDG_STATE_HOME: home }, join(home, ...TAIL), { checkout, gitDir });
}

/** The refusal of a worktree under the state home `home`, which XDG_STATE_HOME names, inside `label` `dir`. */
function refused(home: string, label: string, dir: string): string {
  return (
    `the run's worktree would be ${join(home, ...TAIL)}, inside ${label} ${dir}; it must be outside the ` +
    `repository's work tree and its git directory. XDG_STATE_HOME is ${home}: set XDG_STATE_HOME to an absolute ` +
    "directory outside both"
  );
}

describe("placeRefusal refuses a worktree", () => {
  test("in the checkout, under a state home that does not exist yet, and creates nothing", () => {
    const repo = newRepo();
    const home = join(repo.dir, ".state", "deeper");
    expect(refusal(repo, home)).toBe(refused(home, "this checkout", repo.dir));
    expect(existsSync(join(repo.dir, ".state"))).toBe(false);
  });

  test("in the git directory", () => {
    const repo = newRepo();
    expect(refusal(repo, join(repo.dir, ".git", "state"))).toContain(
      `inside the git directory ${join(repo.dir, ".git")};`,
    );
  });

  test("in the checkout through a symbolic link into it", () => {
    const repo = newRepo();
    mkdirSync(join(repo.dir, "sub"));
    const link = join(repo.stateHome, "link");
    symlinkSync(join(repo.dir, "sub"), link);
    expect(refusal(repo, link)).toContain(`inside this checkout ${repo.dir};`);
  });

  test("in the checkout under a file of it", () => {
    const repo = newRepo();
    writeFileSync(join(repo.dir, "file"), "x");
    expect(refusal(repo, join(repo.dir, "file"))).toContain(`inside this checkout ${repo.dir};`);
  });

  test("in the main worktree, from a linked worktree inside it", () => {
    const repo = newRepo();
    const linked = join(repo.dir, ".worktrees", "linked");
    repo.git("worktree", "add", "--quiet", linked, "-b", "linked");
    expect(refusal(repo, join(repo.dir, ".state"), linked)).toContain(`inside the main worktree ${repo.dir};`);
    expect(refusal(repo, join(linked, ".state"), linked)).toContain(`inside this checkout ${linked};`);
  });

  // On a case-insensitive file system, such as macOS's default, the checkout in upper case is the checkout; on a
  // case-sensitive one it is no directory at all, so the worktree would be elsewhere.
  test("in the checkout by a path in another case, where the file system ignores case", () => {
    const repo = newRepo();
    const upper = repo.dir.toUpperCase();
    const home = join(upper, ".state");
    expect(refusal(repo, home)).toBe(existsSync(upper) ? refused(home, "this checkout", repo.dir) : null);
  });

  test("and says where the state home came from when XDG_STATE_HOME is not set", () => {
    const repo = newRepo();
    const gitDir = createGit(repo.env).commonDir(repo.dir);
    const home = join(repo.dir, ".local", "state");
    expect(placeRefusal({ HOME: repo.dir }, join(home, ...TAIL), { checkout: repo.dir, gitDir })).toContain(
      `XDG_STATE_HOME is not set to an absolute path, so the state home is ${home}: `,
    );
  });
});

describe("placeRefusal accepts a worktree", () => {
  test.each([
    ["next to the checkout", (repo: FixtureRepo) => repo.stateHome],
    ["next to it, under a name that starts with the checkout's", (repo: FixtureRepo) => `${repo.dir}-state`],
    ["in a parent of the checkout", (repo: FixtureRepo) => join(repo.dir, "..")],
    [
      "through a symbolic link in the checkout that points out of it",
      (repo: FixtureRepo) => {
        symlinkSync(repo.stateHome, join(repo.dir, "out"));
        return join(repo.dir, "out");
      },
    ],
  ])("%s", (_, home) => {
    const repo = newRepo();
    expect(refusal(repo, home(repo))).toBe(null);
  });
});
