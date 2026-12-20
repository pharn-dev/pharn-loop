// What counts as a person's acceptance of this host (CORE-1349), on real files and git repositories: the form, the
// permissions and the place of the record, and which layouts of a repository share one. That `run` refuses without one
// is in test/driver/host-acceptance.test.ts.
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { createGit, LOCATION_VARIABLES } from "../../src/git.js";
import {
  type AcceptancePlace,
  type AcceptanceRequest,
  acceptancePlace,
  accountHome,
  MAX_ACCEPTANCE_BYTES,
  readAcceptance,
  recordAcceptance,
  revokeAcceptance,
} from "../../src/host-acceptance.js";
import { createFixtureRepo, type FixtureRepo, NO_HOME, TEST_ACCOUNT_HOME } from "../support/fixture-repo.js";

const NOW = "2026-12-20T16:01:02.345Z";
const LATER = "2026-12-21T16:01:02.345Z";
const NOTHING = { kind: "none", why: null };
const root = process.geteuid?.() === 0;

function newRepo(): FixtureRepo {
  const repo = createFixtureRepo();
  onTestFinished(repo.cleanup);
  return repo;
}

/** What the command line asks with in `checkout`. */
function request(repo: FixtureRepo, checkout = repo.dir, env: NodeJS.ProcessEnv = {}): AcceptanceRequest {
  const git = createGit(repo.env);
  const gitDir = git.commonDir(checkout);
  return {
    env: { ...repo.env, ...env },
    home: repo.home,
    repository: { checkout, gitDir, worktrees: git.worktrees(checkout) },
  };
}

function placeOf(asked: AcceptanceRequest): AcceptancePlace {
  const place = acceptancePlace(asked);
  if ("why" in place) throw new Error(place.why);
  return place;
}

/** An accepted repository: what it is asked with, and where its record is. */
function accepted(): { repo: FixtureRepo; asked: AcceptanceRequest; path: string } {
  const repo = newRepo();
  const asked = request(repo);
  const place = placeOf(asked);
  expect(recordAcceptance(asked, NOW)).toEqual({ kind: "recorded", at: NOW, place });
  return { repo, asked, path: place.path };
}

/** Why what is recorded does not count, where the next `host accept` puts that right. */
function whyOf(asked: AcceptanceRequest): string | null {
  const found = readAcceptance(asked);
  if (found.kind !== "none") throw new Error(`the acceptance is ${found.kind}`);
  return found.why;
}

/** Why no acceptance can be recorded at all. */
function impossible(asked: AcceptanceRequest): string {
  const found = readAcceptance(asked);
  if (found.kind !== "impossible") throw new Error(`the acceptance is ${found.kind}`);
  return found.why;
}

describe("the home directory", () => {
  // The account's own home is out of reach of every test: see test/support/account-home.mjs.
  test("no test sees the account's, in this process or in one it starts", () => {
    expect(accountHome()).toBe(NO_HOME);
    const script = 'process.stdout.write(require("node:os").userInfo().homedir)';
    const homeOf = (env: NodeJS.ProcessEnv): string =>
      execFileSync(process.execPath, ["-e", script], { env }).toString();
    expect(homeOf(process.env)).toBe(NO_HOME);
    const repo = newRepo();
    expect(homeOf(repo.env)).toBe(repo.home);
    expect(repo.env[TEST_ACCOUNT_HOME]).toBe(repo.home);
  });

  // What `accountHome` relies on, on each platform: `userInfo` asks the system, and `homedir` would follow HOME. The
  // child runs without the stand-in and reads a path only: no file of the account's home.
  test("the system's answer does not follow HOME", () => {
    const script =
      'const o = require("node:os"); console.log(o.homedir() === "/set/by/a/repository", o.userInfo().homedir)';
    const env = { PATH: process.env.PATH, HOME: "/set/by/a/repository", XDG_STATE_HOME: "/set/by/a/repository" };
    const { stdout } = spawnSync(process.execPath, ["-e", script], { env, encoding: "utf8" });
    expect(stdout).toMatch(/^true \//);
    expect(stdout).not.toContain("true /set/by/a/repository");
  });

  test("with none named by the system, nothing counts", () => {
    const { asked } = accepted();
    expect(impossible({ ...asked, home: null })).toBe("the system names no home directory for this account");
  });
});

describe("the record", () => {
  test("holds five keys, and only its user can read it or list its directory", () => {
    const { repo, path } = accepted();
    const stat = statSync(join(repo.dir, ".git"), { bigint: true });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      version: 1,
      repository: join(repo.dir, ".git"),
      inode: String(stat.ino),
      created: String(stat.birthtimeNs),
      acceptedAt: NOW,
    });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
    expect(readdirSync(dirname(path))).toHaveLength(1);
  });

  test("is kept when it counts already", () => {
    const { asked, path } = accepted();
    const before = readFileSync(path, "utf8");
    expect(recordAcceptance(asked, LATER)).toEqual({ kind: "already", at: NOW, place: placeOf(asked) });
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  const DAMAGED = "is damaged: ";
  const UNKNOWN = "is in a form this pharn-loop does not know";
  test.each<[string, (text: string) => string, string]>([
    ["an empty file", () => "", `${DAMAGED}it is not JSON`],
    ["a file cut short", (text) => text.slice(0, 40), `${DAMAGED}it is not JSON`],
    ["null", () => "null", `${DAMAGED}it is not an object`],
    ["a list", () => "[]", UNKNOWN],
    ["another version", (text) => text.replace('"version": 1', '"version": 2'), UNKNOWN],
    ["a version as text", (text) => text.replace('"version": 1', '"version": "1"'), UNKNOWN],
    ["a key more", (text) => text.replace("{", '{ "until": "tomorrow",'), UNKNOWN],
    ["a key less", (text) => text.replace(/"inode": "\d+",/, ""), UNKNOWN],
    [
      "another repository's path",
      (text) => text.replace("/repo/.git", "/other/.git"),
      "was given for another repository",
    ],
    ["another inode", (text) => text.replace(/"inode": "/, '"inode": "9'), "was given for another git directory"],
    [
      "another creation time",
      (text) => text.replace(/"created": "/, '"created": "9'),
      "was given for another git directory",
    ],
    ["a time that is none", (text) => text.replace(NOW, "yesterday"), `${DAMAGED}acceptedAt is not a time`],
    [
      "more bytes than a record has",
      (text) => text + " ".repeat(MAX_ACCEPTANCE_BYTES),
      "is too large to be an acceptance",
    ],
  ])("%s is no acceptance, says why, and is replaced by the next one", (_name, change, why) => {
    const { asked, path } = accepted();
    const good = readFileSync(path, "utf8");
    const bad = change(good);
    expect(bad).not.toBe(good);
    writeFileSync(path, bad);
    expect(whyOf(asked)).toContain(`${path} ${why}`);
    expect(recordAcceptance(asked, LATER)).toMatchObject({ kind: "recorded", at: LATER });
  });

  test("is no acceptance when others can write the file, and is replaced by the next one", () => {
    const { asked, path } = accepted();
    chmodSync(path, 0o620);
    expect(whyOf(asked)).toBe(`other users can write ${path}`);
    expect(recordAcceptance(asked, LATER)).toMatchObject({ kind: "recorded", at: LATER });
  });

  test("is no acceptance while others can write its directory, and counts again once they cannot", () => {
    const { asked, path } = accepted();
    const directory = dirname(path);
    chmodSync(directory, 0o720);
    expect(impossible(asked)).toBe(`other users can write ${directory}: remove their access with chmod go-w`);
    chmodSync(directory, 0o700);
    expect(readAcceptance(asked)).toEqual({ kind: "recorded", at: NOW });
  });

  // Root writes in every directory.
  test.runIf(!root)("that cannot be written leaves nothing behind", () => {
    const { asked, path } = accepted();
    rmSync(path);
    chmodSync(dirname(path), 0o500);
    expect(recordAcceptance(asked, NOW)).toEqual({ why: `cannot write ${path}: EACCES` });
    chmodSync(dirname(path), 0o700);
    expect(readdirSync(dirname(path))).toEqual([]);
  });

  // Root reads every file.
  test.runIf(!root)("is no acceptance when it cannot be read", () => {
    const { asked, path } = accepted();
    chmodSync(path, 0o000);
    expect(whyOf(asked)).toBe(`cannot read ${path}: EACCES`);
  });

  test("is no acceptance through a symbolic link, which accept and revoke replace and remove, never follow", () => {
    const { repo, asked, path } = accepted();
    const shipped = join(repo.dir, "shipped.json");
    const link = (): void => {
      rmSync(path);
      symlinkSync(shipped, path);
    };
    const good = readFileSync(path, "utf8");
    writeFileSync(shipped, good, { mode: 0o600 });
    link();
    expect(whyOf(asked)).toBe(`${path} is a symbolic link`);
    expect(recordAcceptance(asked, LATER)).toMatchObject({ kind: "recorded", at: LATER });
    expect(lstatSync(path).isFile()).toBe(true);
    link();
    expect(revokeAcceptance(asked)).toMatchObject({ removed: true });
    expect(readAcceptance(asked)).toEqual(NOTHING);
    expect(readFileSync(shipped, "utf8")).toBe(good);
  });

  test("a directory at its place is no acceptance, and neither replaced nor removed", () => {
    const { asked, path } = accepted();
    rmSync(path);
    mkdirSync(path, { mode: 0o700 });
    expect(impossible(asked)).toBe(`${path} is a directory`);
    expect(recordAcceptance(asked, NOW)).toEqual({ why: `${path} is a directory` });
    expect(revokeAcceptance(asked)).toEqual({ why: expect.stringContaining(`cannot remove ${path}: `) });
    expect(readdirSync(dirname(path))).toHaveLength(1);
  });

  // Nobody writes the pipe: a reader that waited for one would never return.
  test("a pipe at its place is no acceptance, and is not waited on", () => {
    const { asked, path } = accepted();
    rmSync(path);
    execFileSync("mkfifo", ["-m", "600", path]);
    expect(whyOf(asked)).toBe(`${path} is not a file`);
  });

  test("is not written in a directory that is a link or that others can write", () => {
    const { repo, asked, path } = accepted();
    const directory = dirname(path);
    chmodSync(directory, 0o777);
    rmSync(path);
    expect(recordAcceptance(asked, NOW)).toEqual({
      why: `other users can write ${directory}: remove their access with chmod go-w`,
    });
    expect(readdirSync(directory)).toEqual([]);
    rmSync(directory, { recursive: true });
    symlinkSync(repo.stateHome, directory);
    expect(recordAcceptance(asked, NOW)).toEqual({ why: `${directory} is not a directory` });
    expect(readdirSync(repo.stateHome)).toEqual([]);
  });

  // The temporary file cannot be reached either: that must not hide why the record was not written.
  test("says why when a file is where a directory above it should be", () => {
    const repo = newRepo();
    mkdirSync(join(repo.home, ".local"));
    writeFileSync(join(repo.home, ".local", "state"), "");
    const asked = request(repo);
    expect(readAcceptance(asked)).toEqual(NOTHING);
    expect(recordAcceptance(asked, NOW)).toEqual({ why: expect.stringContaining("cannot write ") });
  });

  test("with nothing recorded, there is no reason to give", () => {
    expect(readAcceptance(request(newRepo()))).toEqual(NOTHING);
    expect(readAcceptance({ ...request(newRepo()), home: NO_HOME })).toEqual(NOTHING);
  });
});

describe("the place", () => {
  test("creates nothing when it is only read", () => {
    const repo = newRepo();
    const asked = request(repo);
    readAcceptance(asked);
    revokeAcceptance(asked);
    expect(readdirSync(repo.home)).toEqual([]);
  });

  test("does not follow HOME or XDG_STATE_HOME", () => {
    const { repo, path } = accepted();
    const elsewhere = { HOME: repo.dir, XDG_STATE_HOME: join(repo.dir, ".state") };
    expect(placeOf(request(repo, repo.dir, elsewhere)).path).toBe(path);
    expect(readAcceptance(request(repo, repo.dir, elsewhere))).toEqual({ kind: "recorded", at: NOW });
  });

  test.each(LOCATION_VARIABLES.filter((name) => name !== "GIT_PREFIX"))("does not count while %s is set", (name) => {
    const { repo, asked } = accepted();
    const why = `${name} is set, so git may read another repository than this directory's`;
    const set = { ...asked, env: { ...repo.env, [name]: "/x" } };
    expect(impossible(set)).toBe(why);
    expect(recordAcceptance(set, NOW)).toEqual({ why });
    expect(revokeAcceptance(set)).toEqual({ why });
  });

  test("counts with GIT_PREFIX, which git sets for an alias", () => {
    const { repo } = accepted();
    expect(readAcceptance(request(repo, repo.dir, { GIT_PREFIX: "src/" }))).toEqual({ kind: "recorded", at: NOW });
  });

  test("does not count inside the repository: a home linked into the work tree, or into the git directory", () => {
    const { repo, asked } = accepted();
    const home = join(dirname(repo.dir), "home-2");
    for (const [target, label] of [
      [repo.dir, "this checkout"],
      [join(repo.dir, ".git"), "the git directory"],
    ] as const) {
      mkdirSync(join(home, ".local"), { recursive: true });
      symlinkSync(target, join(home, ".local", "state"));
      const directory = join(home, ".local", "state", "pharn-loop", "host-execution");
      const why = `its place ${directory} is inside ${label} ${target}`;
      expect(impossible({ ...asked, home })).toBe(why);
      expect(recordAcceptance({ ...asked, home }, NOW)).toEqual({ why });
      expect(existsSync(join(target, "pharn-loop"))).toBe(false);
      rmSync(home, { recursive: true });
    }
  });

  test("says why when the git directory cannot be read", () => {
    const { repo, asked } = accepted();
    const gone = join(repo.dir, "gone");
    expect(impossible({ ...asked, repository: { ...asked.repository, gitDir: gone } })).toBe(
      `cannot read the git directory ${gone}: ENOENT`,
    );
  });

  // A directory of a file system that keeps no creation time: the inode alone is given again to a later directory.
  test("does not count where the file system does not say when the git directory was created", () => {
    const { asked } = accepted();
    const gitDir = process.platform === "darwin" ? "/dev" : "/proc";
    expect(impossible({ ...asked, repository: { ...asked.repository, gitDir } })).toBe(
      `the file system does not say when ${gitDir} was created, so nothing can be tied to it`,
    );
  });
});

describe("the repository", () => {
  test("is one for all its worktrees, and for those of a bare one", () => {
    const { repo } = accepted();
    const linked = join(dirname(repo.dir), "linked");
    repo.git("worktree", "add", "--quiet", "-b", "linked", linked);
    expect(readAcceptance(request(repo, linked))).toEqual({ kind: "recorded", at: NOW });

    const bare = join(dirname(repo.dir), "bare.git");
    repo.git("clone", "--quiet", "--bare", repo.dir, bare);
    const [one, two] = ["one", "two"].map((name) => {
      const path = join(dirname(repo.dir), name);
      repo.git("-C", bare, "worktree", "add", "--quiet", "-b", name, path);
      return request(repo, path);
    }) as [AcceptanceRequest, AcceptanceRequest];
    expect(readAcceptance(one)).toEqual(NOTHING);
    expect(recordAcceptance(one, LATER)).toMatchObject({ kind: "recorded" });
    expect(readAcceptance(two)).toEqual({ kind: "recorded", at: LATER });
  });

  test("a submodule is its own, and so is a repository whose git directory is elsewhere", () => {
    const { repo } = accepted();
    const submodule = join(repo.dir, "sub");
    repo.git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", repo.dir, "sub");
    expect(readAcceptance(request(repo, submodule))).toEqual(NOTHING);

    const separate = join(dirname(repo.dir), "separate");
    const gitDir = join(dirname(repo.dir), "separate-git");
    repo.git("init", "--quiet", `--separate-git-dir=${gitDir}`, separate);
    const asked = request(repo, separate);
    expect(placeOf(asked).identity.repository).toBe(gitDir);
    expect(recordAcceptance(asked, LATER)).toMatchObject({ kind: "recorded" });
    expect(readAcceptance(asked)).toEqual({ kind: "recorded", at: LATER });
  });

  test("is the same one through a symbolic link", () => {
    const { repo } = accepted();
    const link = join(dirname(repo.dir), "link");
    symlinkSync(repo.dir, link);
    expect(readAcceptance(request(repo, link))).toEqual({ kind: "recorded", at: NOW });
  });
});
