// Where a run's worktree may go: never inside the checkout, a worktree git lists or the git directory, however the path
// reaches there (CORE-1241). That `run` refuses such a place before it makes anything is in test/driver/worktree.test.ts.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { createGit } from "../../src/git.js";
import { foldsLetterCase, placeRefusal } from "../../src/worktree-path.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";

const TAIL = ["pharn-loop", "worktrees", "repo-0123abcd", "20261211T103500123Z-a1b2c3"];

function newRepo(): FixtureRepo {
  const repo = createFixtureRepo();
  onTestFinished(repo.cleanup);
  return repo;
}

/** What `run` in `checkout` passes to placeRefusal about the repository. */
function repoOf(repo: FixtureRepo, checkout: string): Parameters<typeof placeRefusal>[2] {
  const git = createGit(repo.env);
  return { checkout, gitDir: git.commonDir(checkout), worktrees: git.worktrees(checkout) };
}

/** Why `run` in `checkout` would not put a worktree under the state home `home`, or null when it would. */
function refusal(repo: FixtureRepo, home: string, checkout = repo.dir): string | null {
  return placeRefusal({ XDG_STATE_HOME: home }, join(home, ...TAIL), repoOf(repo, checkout));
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
    const home = join(repo.dir, ".local", "state");
    expect(placeRefusal({ HOME: repo.dir }, join(home, ...TAIL), repoOf(repo, repo.dir))).toContain(
      `XDG_STATE_HOME is not set to an absolute path, so the state home is ${home}: `,
    );
  });

  test("in another linked worktree of the repository", () => {
    const repo = newRepo();
    const other = join(repo.stateHome, "other");
    repo.git("worktree", "add", "--quiet", other, "-b", "other");
    expect(refusal(repo, join(other, ".state"))).toContain(`inside the worktree ${other};`);
  });

  // XDG_STATE_HOME is outside, so moving it is not the only way out: the link under it is what leads in.
  test("in the checkout through a symbolic link under a state home outside it", () => {
    const repo = newRepo();
    const xdg = join(repo.stateHome, "xdg");
    mkdirSync(xdg);
    mkdirSync(join(repo.dir, ".cache"));
    symlinkSync(join(repo.dir, ".cache"), join(xdg, "pharn-loop"));
    expect(refusal(repo, xdg)).toBe(
      `the run's worktree would be ${join(xdg, ...TAIL)}, inside this checkout ${repo.dir}; it must be outside the ` +
        `repository's work tree and its git directory. XDG_STATE_HOME is ${xdg}, which is outside both, but the ` +
        `path under it resolves to ${realpathSync(join(repo.dir, ".cache"))}: remove the symbolic link that leads ` +
        "there, or set XDG_STATE_HOME to another absolute directory outside both",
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

  // A bare repository named `.git` is no work tree: a state home next to it is outside every worktree. git lists it
  // without its `.git`, as the directory around it, so only its `bare` keeps that directory from being guarded.
  test("next to a bare repository named .git, from a worktree of it", () => {
    const repo = newRepo();
    const dir = join(repo.stateHome, "bare");
    repo.git("clone", "--quiet", "--bare", repo.dir, join(dir, ".git"));
    const linked = join(dir, "linked");
    execFileSync("git", ["-C", join(dir, ".git"), "worktree", "add", "--quiet", linked, "-b", "linked"], {
      env: repo.env,
      stdio: "ignore",
    });
    expect(createGit(repo.env).worktrees(linked)).toEqual([
      { path: dir, bare: true },
      { path: linked, bare: false },
    ]);
    expect(refusal(repo, join(dir, ".state"), linked)).toBe(null);
  });

  test("when a worktree git still lists was removed by hand", () => {
    const repo = newRepo();
    const gone = join(repo.stateHome, "gone");
    repo.git("worktree", "add", "--quiet", gone, "-b", "gone");
    rmSync(gone, { recursive: true });
    expect(createGit(repo.env).worktrees(repo.dir)).toContainEqual({ path: gone, bare: false });
    expect(refusal(repo, join(repo.stateHome, "home"))).toBe(null);
  });
});

test("worktrees does not take a listing cut short at the buffer for a whole one, though git exits 0", () => {
  const repo = newRepo();
  const bin = join(repo.stateHome, "bin");
  mkdirSync(bin);
  // Past 64 MiB, node stops reading and sends SIGTERM. This git ignores it and the closed pipe, so it always exits 0.
  // Called without -z, it fails: the newline form is never read.
  writeFileSync(
    join(bin, "git"),
    "#!/bin/sh\ntrap '' TERM PIPE\n" +
      'for arg in "$@"; do [ "$arg" = -z ] && {\n' +
      "printf 'worktree /a\\0\\0'; yes xxxxxxxxxxxxxxxx | head -c 67200000; exit 0; } 2> /dev/null; done\n" +
      "echo 'no newline form' >&2; exit 1\n",
    { mode: 0o755 },
  );
  const git = createGit({ ...repo.env, PATH: `${bin}:${repo.env.PATH ?? ""}` });
  expect(() => git.worktrees(repo.dir)).toThrow("ENOBUFS");
});

describe("foldsLetterCase", () => {
  /** A new directory that holds the file `Name`, and whether the file system finds it as `name`. */
  const probed = (): { dir: string; folds: boolean } => {
    const dir = join(newRepo().stateHome, "Probe");
    mkdirSync(dir);
    writeFileSync(join(dir, "Name"), "");
    return { dir, folds: existsSync(join(dir, "name")) };
  };

  test("says what the file system does with a name that is there, and creates nothing", () => {
    const { dir, folds } = probed();
    expect(foldsLetterCase(dir)).toBe(folds);
    expect(readdirSync(dir)).toEqual(["Name"]);
  });

  test("asks the deepest directory that exists for a path that does not, and creates nothing", () => {
    const { dir, folds } = probed();
    expect(foldsLetterCase(join(dir, "worktrees", "run"))).toBe(folds);
    expect(readdirSync(dir)).toEqual(["Name"]);
  });

  test("asks the directory above one whose names hold no letter", () => {
    const { dir, folds } = probed();
    mkdirSync(join(dir, "1"));
    writeFileSync(join(dir, "1", "2"), "");
    expect(foldsLetterCase(join(dir, "1"))).toBe(folds);
  });

  test.runIf(process.platform === "linux")("is false where one directory holds a name in two letter cases", () => {
    const { dir } = probed();
    writeFileSync(join(dir, "nAME"), "");
    expect(foldsLetterCase(dir)).toBe(false);
  });
});
