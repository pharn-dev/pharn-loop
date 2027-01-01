// What `checkOutAlone` leaves in a run's work tree, what it never touches, and `holdsOnly`, which a resume asks
// (CORE-1266), on real repositories; and that what its checkout writes is what the commit holds (CORE-1345).
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, onTestFinished, test } from "vitest";
import { NO_CONVERSIONS } from "../../src/conversions.js";
import type { SetupFiles } from "../../src/driver/ports.js";
import { newRunId } from "../../src/driver/run-id.js";
import type { Conversions } from "../../src/driver/state.js";
import { blobIdOnDisk, createGit } from "../../src/git.js";
import { copyRepositoryObjects } from "../../src/objects.js";
import {
  asidesOf,
  emptyWorkTree,
  isMountPoint,
  markIdle,
  mountPointIn,
  mountPoints,
  openDirectories,
  stampPath,
  touchedSince,
} from "../../src/work-tree-files.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";

interface Worktree {
  repo: FixtureRepo;
  root: string;
  /** The repository's git common directory, from which the driver calls it. */
  common: string;
  git: ReturnType<typeof createGit>;
  /** `checkOutAlone` on the worktree, or on `path`, as before the first round of a run. */
  alone: (request?: { keep?: string[]; before?: string; setAside?: boolean; path?: string }) => string | null;
  /** The filters of `global`, as a run records the Git LFS set up there: `alone` runs them, and no other. */
  conversions: Conversions;
}

/**
 * A repository with a linked worktree of it named as a run's, in the fixture's own directory. `global`, each key with
 * its value, goes in a global configuration file of the fixture's own, which every git call of the test then reads;
 * given as a function, it gets the fixture's directory, which holds the repository.
 */
function withWorktree(
  files: Record<string, string>,
  global: Record<string, string> | ((top: string) => Record<string, string>) = {},
): Worktree {
  const repo = createFixtureRepo(files);
  onTestFinished(repo.cleanup);
  const settings = typeof global === "function" ? global(dirname(repo.dir)) : global;
  if (Object.keys(settings).length > 0) {
    const file = join(dirname(repo.dir), "gitconfig");
    for (const [key, value] of Object.entries(settings)) repo.git("config", "--file", file, key, value);
    repo.env.GIT_CONFIG_GLOBAL = file;
  }
  const root = join(dirname(repo.dir), "worktrees", newRunId());
  repo.git("worktree", "add", "--quiet", "--detach", root);
  const git = createGit(repo.env);
  const common = join(repo.dir, ".git");
  const filters = Object.fromEntries(Object.entries(settings).filter(([key]) => key.startsWith("filter.")));
  const conversions = { ...NO_CONVERSIONS, filters };
  const alone: Worktree["alone"] = ({ keep = [], before = "HEAD", setAside = false, path = root } = {}) =>
    git.checkOutAlone(common, path, { keep, before, setAside, conversions });
  return { repo, root, common, git, alone, conversions };
}

function write(root: string, path: string, content = "x\n"): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

/** Every file, link and empty directory below `dir`, with the content of each file: what must not change. */
function listing(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return `${path} ${entry.isFile() ? readFileSync(path, "latin1") : lstatSync(path).mode}`;
    })
    .sort();
}

const FORGE_OBJECT = fileURLToPath(new URL("../support/forge-object.mjs", import.meta.url));
const FILES = { ".gitignore": "ignored/\n*.local\nnode_modules\n", "src/a.txt": "a\n", "tool.sh": "#!/bin/sh\n" };
const ALLOW = ["-c", "protocol.file.allow=always"];
/** An identity for a commit in a repository the fixture did not make, which has none of its own. */
const AS = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];

test("a record of another worktree that cannot be read stops nothing: only the run's own is read", () => {
  const { repo, root, alone } = withWorktree(FILES);
  repo.git("worktree", "add", "--quiet", "--detach", join(dirname(repo.dir), "linked"));
  const record = join(repo.dir, ".git/worktrees/linked/gitdir");
  rmSync(record);
  symlinkSync("gitdir", record);
  write(root, "left.txt");
  alone();
  expect(existsSync(join(root, "left.txt"))).toBe(false);
  expect(readFileSync(join(root, "src/a.txt"), "utf8")).toBe("a\n");
});

test("a checkout that fails for another reason says nothing of Git LFS, though the run recorded it (CORE-1531)", () => {
  const { repo, common, alone } = withWorktree(FILES, { "filter.lfs.smudge": "cat", "filter.lfs.clean": "cat" });
  const id = repo.git("rev-parse", "HEAD:src/a.txt").trim();
  rmSync(join(common, "objects", id.slice(0, 2), id.slice(2)));
  expect(alone).toThrow(/^(?!.*Git LFS).*reset --hard.* failed: /s);
});

test("leaves the commit and nothing else: ignored, untracked, nested repositories and what git never lists go", () => {
  const { repo, root, alone } = withWorktree(FILES);
  for (const path of ["ignored/deep/x", "b.local", "new.txt", "src/.git/hidden.js"]) write(root, path);
  repo.git("init", "--quiet", join(root, "nested"));
  write(root, "src/a.txt", "edited\n");
  expect(alone()).toBeNull();
  expect(readdirSync(root).sort()).toEqual([".git", ".gitignore", "src", "tool.sh"]);
  expect(readdirSync(join(root, "src"))).toEqual(["a.txt"]);
  expect(readFileSync(join(root, "src/a.txt"), "utf8")).toBe("a\n");
  expect(repo.git("-C", root, "status", "--porcelain")).toBe("");
});

test("setup changes a file's length or replaces its bytes at the same length (CORE-1390)", () => {
  const { root, common, git } = withWorktree(FILES);
  const beforeSetup: SetupFiles = new Map();
  git.checkOutAlone(common, root, { keep: [], before: "HEAD", setAside: false, beforeSetup });
  expect(beforeSetup.get("src/a.txt")?.size).toBe(2);
  for (const text of ["longer\n", "b\n", "a\n"]) {
    write(root, "src/a.txt", text);
    expect(git.leftOut(root, beforeSetup)).toEqual(text === "a\n" ? [] : ["src/a.txt"]);
  }
});

test("the setup comparison sees executable bits and link targets, and does not follow a replaced directory (CORE-1390)", () => {
  const { repo, root, common, git } = withWorktree(FILES);
  symlinkSync("src/a.txt", join(root, "link"));
  repo.git("-C", root, "add", "link");
  repo.git("-C", root, "commit", "-qm", "link");
  const beforeSetup: SetupFiles = new Map();
  git.checkOutAlone(common, root, { keep: [], before: "HEAD", setAside: false, beforeSetup });
  expect(git.leftOut(root, beforeSetup)).toEqual([]);

  rmSync(join(root, "link"));
  symlinkSync("src/b.txt", join(root, "link"));
  expect(git.leftOut(root, beforeSetup)).toEqual(["link"]);

  chmodSync(join(root, "tool.sh"), 0o755);
  rmSync(join(root, "link"));
  symlinkSync("./src/a.txt", join(root, "link"));
  renameSync(join(root, "src"), join(root, "moved"));
  symlinkSync("moved", join(root, "src"));
  expect(git.leftOut(root, beforeSetup)).toEqual(["link", "src/a.txt", "tool.sh"]);
});

test("checks the commit out from the objects directory it is given", async () => {
  const { repo, root, common, git } = withWorktree(FILES);
  const copy = await copyRepositoryObjects(repo.env, common, [git.head(root)]);
  onTestFinished(copy.remove);
  // The repository's own objects then show other content under the id of src/a.txt: the copy does not.
  const id = repo.git("rev-parse", "HEAD:src/a.txt").trim();
  execFileSync("node", [FORGE_OBJECT, join(common, "objects"), id], { input: "forged\n" });
  expect(repo.git("cat-file", "blob", id)).toBe("forged\n");
  rmSync(join(root, "src/a.txt"));
  git.checkOutAlone(common, root, { keep: [], before: "HEAD", setAside: false, objects: copy.objects });
  expect(readFileSync(join(root, "src/a.txt"), "utf8")).toBe("a\n");
  git.checkOutAlone(common, root, { keep: [], before: "HEAD", setAside: false });
  expect(readFileSync(join(root, "src/a.txt"), "utf8")).toBe("forged\n");
});

test("with an object directory, reads every file back from it: a blob the repository no longer holds does not stop the checkout", async () => {
  // The commit's own .gitattributes convert src/a.txt, so the read-back checks it out again, from the objects it reads.
  const { repo, root, common, git } = withWorktree({ ...FILES, ".gitattributes": "*.txt text eol=crlf\n" });
  const tree = repo.git("rev-parse", "HEAD^{tree}").trim();
  const copy = await copyRepositoryObjects(repo.env, common, [git.head(root)], [tree]);
  onTestFinished(copy.remove);
  const id = repo.git("rev-parse", "HEAD:src/a.txt").trim();
  rmSync(join(common, "objects", id.slice(0, 2), id.slice(2)), { force: true });
  // The fixture holds: the repository no longer holds the blob.
  expect(() => repo.git("cat-file", "-e", id)).toThrow();
  expect(
    git.checkOutAlone(common, root, { keep: [], before: tree, setAside: false, objects: copy.objects }),
  ).toBeNull();
  expect(readFileSync(join(root, "src/a.txt"), "utf8")).toBe("a\r\n");
});

test("fetches nothing: an object the copy lacks fails the checkout, and no upload-pack the repository's configuration names runs", async () => {
  const { repo, root, common, git } = withWorktree(FILES);
  const id = repo.git("rev-parse", "HEAD:src/a.txt").trim();
  rmSync(join(common, "objects", id.slice(0, 2), id.slice(2)));
  const copy = await copyRepositoryObjects(repo.env, common, [git.head(root)]);
  onTestFinished(copy.remove);
  expect(copy.missing).toEqual([id]);
  // A promisor remote a turn could set, whose upload-pack stores other content under the id in the copy.
  const marker = join(dirname(repo.dir), "fetched");
  const forge = `printf 'forged\\n' | '${process.execPath}' '${FORGE_OBJECT}' '${copy.objects}' ${id}`;
  repo.git("config", "remote.x.url", repo.dir);
  repo.git("config", "remote.x.promisor", "true");
  repo.git("config", "remote.x.uploadpack", `${forge}; touch '${marker}'; false`);
  expect(() =>
    git.checkOutAlone(common, root, { keep: [], before: "HEAD", setAside: false, objects: copy.objects }),
  ).toThrow();
  expect(existsSync(marker)).toBe(false);
  // Read through the copy's own git directory, whose configuration names no remote.
  expect(() =>
    execFileSync("git", ["cat-file", "-e", id], {
      cwd: repo.dir,
      env: { ...repo.env, GIT_DIR: dirname(copy.objects) },
      stdio: "pipe",
    }),
  ).toThrow();
});

test("writes a file the index held marked skip-worktree", () => {
  const { repo, root, alone } = withWorktree(FILES);
  repo.git("-C", root, "update-index", "--skip-worktree", "src/a.txt");
  rmSync(join(root, "src/a.txt"));
  alone();
  expect(readFileSync(join(root, "src/a.txt"), "utf8")).toBe("a\n");
  expect(repo.git("-C", root, "ls-files", "-v", "src/a.txt")).toBe("H src/a.txt\n");
});

test("writes every file of the commit, whatever sparse checkout the worktree sets", () => {
  const { repo, root, alone } = withWorktree(FILES);
  repo.git("-C", root, "sparse-checkout", "set", "--no-cone", "/*", "!/src/");
  expect(existsSync(join(root, "src/a.txt"))).toBe(false);
  alone();
  expect(readFileSync(join(root, "src/a.txt"), "utf8")).toBe("a\n");
  expect(repo.git("-C", root, "ls-files", "-v", "src/a.txt")).toBe("H src/a.txt\n");
  expect(repo.git("-C", root, "status", "--porcelain")).toBe("");
});

test("writes every file of the commit, also with a sparse checkout set only in the repository's configuration", () => {
  const { repo, root, alone } = withWorktree(FILES);
  const gitDir = repo.git("-C", root, "rev-parse", "--absolute-git-dir").trim();
  mkdirSync(join(gitDir, "info"), { recursive: true });
  writeFileSync(join(gitDir, "info", "sparse-checkout"), "/*\n!/src/\n");
  repo.git("config", "core.sparseCheckout", "true");
  alone();
  expect(readFileSync(join(root, "src/a.txt"), "utf8")).toBe("a\n");
  expect(repo.git("-C", root, "ls-files", "-v", "src/a.txt")).toBe("H src/a.txt\n");
});

test("does not touch the files it is to keep, and passes over one that is not there", () => {
  const { root, alone } = withWorktree(FILES);
  write(root, "deep/conf.local", "conf\n");
  write(root, "deep/other.local");
  chmodSync(join(root, "deep/conf.local"), 0o600);
  symlinkSync("deep/conf.local", join(root, "link.local"));
  const before = lstatSync(join(root, "deep/conf.local"), { bigint: true });
  alone({ keep: ["deep/conf.local", "link.local", "gone.local"] });
  expect(readdirSync(root).sort()).toEqual([".git", ".gitignore", "deep", "link.local", "src", "tool.sh"]);
  expect(readdirSync(join(root, "deep"))).toEqual(["conf.local"]);
  // The file itself, never a copy: a driver killed here cannot lose it.
  const after = lstatSync(join(root, "deep/conf.local"), { bigint: true });
  expect([after.ino, after.ctimeNs]).toEqual([before.ino, before.ctimeNs]);
  expect(lstatSync(join(root, "link.local")).isSymbolicLink()).toBe(true);
});

// Linux file systems take a name that is not UTF-8, macOS refuses it.
test.runIf(process.platform === "linux")("removes an ignored directory whose name is not UTF-8", () => {
  const { root, alone } = withWorktree(FILES);
  mkdirSync(join(root, "ignored"));
  const dir = Buffer.concat([Buffer.from(`${root}/ignored/caf`), Buffer.of(0xe9)]);
  mkdirSync(dir);
  writeFileSync(Buffer.concat([dir, Buffer.from("/x")]), "x\n");
  alone();
  expect(existsSync(join(root, "ignored"))).toBe(false);
});

describe("nothing outside the run's worktree is removed", () => {
  test("a symbolic link goes and what it names stays: a directory, a file, and one at a kept file's directory", () => {
    const { repo, root, alone } = withWorktree(FILES);
    const outside = join(dirname(repo.dir), "outside");
    write(outside, "pkg/index.js");
    write(outside, "conf.local", "a person's\n");
    const before = listing(outside);
    symlinkSync(outside, join(root, "node_modules"));
    mkdirSync(join(root, "ignored"));
    symlinkSync(join(outside, "pkg"), join(root, "ignored/pkg"));
    symlinkSync(join(outside, "conf.local"), join(root, "a.local"));
    symlinkSync(outside, join(root, "deep"));
    linkSync(join(outside, "conf.local"), join(root, "hard.local"));
    alone({ keep: ["deep/conf.local"] });
    expect(readdirSync(root).sort()).toEqual([".git", ".gitignore", "src", "tool.sh"]);
    expect(listing(outside)).toEqual(before);
  });

  test("a worktree that is reached through a symbolic link above it is the run's own", () => {
    const { repo, root, alone } = withWorktree(FILES);
    const link = join(dirname(repo.dir), "state-link");
    symlinkSync(dirname(root), link);
    write(root, "b.local");
    alone({ path: join(link, root.slice(dirname(root).length + 1)) });
    expect(existsSync(join(root, "b.local"))).toBe(false);
  });

  /** A directory of a person's at `at`, with a repository in it when `repo` is given. */
  const persons = (at: string, repo?: FixtureRepo): void => {
    write(at, "work.txt", "a person's\n");
    repo?.git("init", "--quiet", at);
  };

  test.each<[string, RegExp, (worktree: Worktree, away: string) => string]>([
    [
      "a path that is no run's, though git records it",
      /not a run's worktree/,
      ({ repo }, away) => {
        repo.git("worktree", "add", "--quiet", "--detach", away);
        return away;
      },
    ],
    ["the person's own checkout", /not a run's worktree/, ({ repo }) => repo.dir],
    [
      "a path named as a run's that git does not record",
      /is not a worktree of this repository/,
      (_, away) => join(away, newRunId()),
    ],
    [
      "a worktree of another repository, named as a run's",
      /is not a worktree of this repository/,
      (_, away) => {
        const other = createFixtureRepo({ "a.txt": "a\n" });
        onTestFinished(other.cleanup);
        const path = join(away, newRunId());
        other.git("worktree", "add", "--quiet", "--detach", path);
        return path;
      },
    ],
    [
      "a symbolic link in the worktree's place, to a person's directory",
      /it was replaced/,
      ({ root }, away) => {
        renameSync(root, `${root}-moved`);
        persons(away);
        symlinkSync(away, root);
        return root;
      },
    ],
    [
      "a symbolic link in the worktree's place, to the worktree itself",
      /it was replaced/,
      ({ root }) => {
        renameSync(root, `${root}-moved`);
        symlinkSync(`${root}-moved`, root);
        return root;
      },
    ],
    [
      "a link above the worktree that now leads to another directory",
      /is not a worktree of this repository/,
      ({ root }, away) => {
        // git records the real path, and the run's state the one through the link.
        const link = `${dirname(root)}-link`;
        const id = root.slice(dirname(root).length + 1);
        cpSync(root, join(away, id), { recursive: true });
        symlinkSync(away, link);
        return join(link, id);
      },
    ],
    [
      "another repository in the worktree's place",
      /it was replaced/,
      ({ repo, root }) => {
        rmSync(root, { recursive: true });
        persons(root, repo);
        return root;
      },
    ],
    [
      "a directory with no repository in the worktree's place",
      /it was replaced/,
      ({ root }) => {
        rmSync(root, { recursive: true });
        persons(root);
        return root;
      },
    ],
    [
      "another worktree of the repository moved to the worktree's place",
      /its \.git names another/,
      ({ repo, root }, away) => {
        repo.git("worktree", "add", "--quiet", "--detach", away);
        rmSync(root, { recursive: true });
        renameSync(away, root);
        return root;
      },
    ],
    [
      "a .git that names another worktree of the repository, with the run's name in another directory",
      /its \.git names another/,
      ({ repo, root }, away) => {
        const twin = join(away, basename(root));
        repo.git("worktree", "add", "--quiet", "--detach", twin);
        copyFileSync(join(twin, ".git"), join(root, ".git"));
        return root;
      },
    ],
    [
      "a directory whose .git names nothing",
      /its \.git names another/,
      ({ root }) => {
        writeFileSync(join(root, ".git"), "gitdir: /nowhere/at/all\n");
        return root;
      },
    ],
  ])("refuses %s, and removes nothing", (_name, why, place) => {
    const worktree = withWorktree(FILES);
    const around = dirname(worktree.repo.dir);
    write(worktree.root, "b.local");
    const path = place(worktree, join(around, "away"));
    const before = listing(around);
    for (const setAside of [false, true]) expect(() => worktree.alone({ path, setAside })).toThrow(why);
    expect(listing(around).filter((line) => !line.includes("/.git/"))).toEqual(
      before.filter((line) => !line.includes("/.git/")),
    );
  });

  test("a core.worktree, GIT_DIR or GIT_WORK_TREE that names a person's checkout does not lead the checkout there", () => {
    const { repo, root, common } = withWorktree(FILES);
    write(repo.dir, "src/a.txt", "a person's edit\n");
    repo.git("add", "src/a.txt");
    write(repo.dir, "src/a.txt", "a later edit\n");
    const status = repo.git("status", "--porcelain");
    repo.git("-C", root, "config", "extensions.worktreeConfig", "true");
    repo.git("-C", root, "config", "--worktree", "core.worktree", repo.dir);
    write(root, "b.local");
    const git = createGit({ ...repo.env, GIT_DIR: common, GIT_WORK_TREE: repo.dir });
    git.checkOutAlone(common, root, { keep: [], before: "HEAD", setAside: false });
    expect(readdirSync(root).sort()).toEqual([".git", ".gitignore", "src", "tool.sh"]);
    expect(repo.git("status", "--porcelain")).toBe(status);
    expect(readFileSync(join(repo.dir, "src/a.txt"), "utf8")).toBe("a later edit\n");
  });

  // Only macOS mounts a disk image without root. On Linux the list below finds the mount points, bind mounts included.
  test.runIf(process.platform === "darwin")("refuses a worktree with a disk mounted in it, and removes nothing", () => {
    const { repo, root, alone } = withWorktree(FILES);
    const image = join(dirname(repo.dir), "disk.dmg");
    const at = join(root, "ignored/disk");
    write(root, "b.local");
    mkdirSync(at, { recursive: true });
    execFileSync("hdiutil", ["create", "-quiet", "-size", "2m", "-fs", "HFS+", "-volname", "disk", image]);
    execFileSync("hdiutil", ["attach", "-quiet", "-nobrowse", "-mountpoint", at, image]);
    try {
      write(at, "work.txt", "a person's\n");
      expect(() => alone()).toThrow(
        `another file system is mounted in the worktree, at ${JSON.stringify(realpathSync(at))}`,
      );
      expect(readFileSync(join(at, "work.txt"), "utf8")).toBe("a person's\n");
      expect(existsSync(join(root, "b.local"))).toBe(true);
    } finally {
      execFileSync("hdiutil", ["detach", "-quiet", "-force", at]);
    }
  });

  // /dev holds mounts of its own on Linux: /dev/pts and /dev/shm.
  test.runIf(process.platform === "linux")("finds a mount point below a directory", () => {
    expect(mountPointIn("/dev")).toMatch(/^\/dev\/./);
  });

  test("reads Linux's list of mount points, with the characters it escapes", () => {
    const list =
      "22 1 8:1 / / rw - ext4 /dev/sda1 rw\n98 22 8:1 /srv/data /home/me/a\\040b\\134c rw shared:1 - ext4 /dev/sda1 rw\n";
    expect(mountPoints(list)).toEqual(["/", "/home/me/a b\\c"]);
  });

  test("finds no mount point in a directory without one", () => {
    const { root } = withWorktree(FILES);
    expect(mountPointIn(root)).toBeNull();
  });

  test("tells a directory that something is mounted at itself, by Linux's list or by its device", () => {
    const { root } = withWorktree(FILES);
    const list = join(dirname(root), "mountinfo");
    // As a bind mount of the same device shows, which nothing but this list tells.
    writeFileSync(list, `98 22 8:1 /srv/data ${realpathSync(root)} rw shared:1 - ext4 /dev/sda1 rw\n`);
    expect(isMountPoint(root, list)).toBe(true);
    expect(isMountPoint(join(root, "src"), list)).toBe(false);
    expect(isMountPoint(root)).toBe(false);
    expect(isMountPoint("/dev")).toBe(true);
  });

  test("on Linux, refuses when the list of mount points cannot be read; elsewhere there is none to read", () => {
    const { root } = withWorktree(FILES);
    const missing = join(root, "no-mountinfo");
    expect(() => mountPointIn(root, missing, "linux")).toThrow(`cannot read the mount points in ${missing}: `);
    expect(mountPointIn(root, missing, "darwin")).toBeNull();
  });

  test("a directory the run's user made read-only is opened and removed with what it holds, and so is a file beside the commit's in a committed directory made read-only", () => {
    const { root, alone } = withWorktree(FILES);
    write(root, "ignored/locked/deeper/x");
    write(root, "ignored/shut/y");
    write(root, "src/new.txt");
    const modes: [string, number][] = [
      ["ignored/locked/deeper", 0o500],
      ["ignored/locked", 0o555],
      ["ignored/shut", 0o500],
      ["src", 0o555],
    ];
    for (const [dir, mode] of modes) chmodSync(join(root, dir), mode);
    // Registered after the repository's cleanup, so it runs first: what is left can then be removed.
    onTestFinished(() => {
      for (const [dir] of modes) {
        try {
          chmodSync(join(root, dir), 0o755);
        } catch {
          // Removed.
        }
      }
    });
    expect(alone()).toBeNull();
    expect(existsSync(join(root, "ignored"))).toBe(false);
    expect(existsSync(join(root, "src/new.txt"))).toBe(false);
    expect(readFileSync(join(root, "src/a.txt"), "utf8")).toBe("a\n");
    expect(readdirSync(root).sort()).toEqual([".git", ".gitignore", "src", "tool.sh"]);
  });

  test("a symbolic link to a read-only directory goes, and the directory it names keeps its mode and its files", () => {
    const { repo, root, alone } = withWorktree(FILES);
    const outside = join(dirname(repo.dir), "outside");
    write(outside, "z");
    chmodSync(outside, 0o555);
    onTestFinished(() => chmodSync(outside, 0o755));
    symlinkSync(outside, join(root, "link.local"));
    alone();
    expect(() => lstatSync(join(root, "link.local"))).toThrow(/ENOENT/);
    expect(lstatSync(outside).mode & 0o777).toBe(0o555);
    expect(readFileSync(join(outside, "z"), "utf8")).toBe("x\n");
  });

  // Root may write any directory, so no directory stops it.
  test.skipIf(process.getuid?.() === 0)(
    "a directory the run's user does not own and cannot write stops the opening, and nothing is changed",
    () => {
      const { root } = withWorktree(FILES);
      write(root, "ignored/locked/x");
      chmodSync(join(root, "ignored/locked"), 0o555);
      onTestFinished(() => chmodSync(join(root, "ignored/locked"), 0o755));
      // Another user's id: no directory of the worktree is that user's own.
      expect(() => openDirectories(root, [], -2)).toThrow(
        `cannot remove what ${JSON.stringify(join(root, "ignored/locked"))} holds: the run's user does not own it and cannot write it`,
      );
      expect(lstatSync(join(root, "ignored/locked")).mode & 0o777).toBe(0o555);
      expect(existsSync(join(root, "ignored/locked/x"))).toBe(true);
    },
  );
});

describe("setting aside", () => {
  // `makeAside` counts from 1, so a turn knows the name: a file git's configuration includes there is read by the checkout.
  test("starts no filter that a file it moves aside sets, which an include.path names where it goes", () => {
    const { repo, root, alone } = withWorktree({ ...FILES, ".gitattributes": "src/a.txt filter=x\n" });
    write(root, "ignored/a.cfg", `[filter "x"]\n\tsmudge = touch '${root}.ran' && cat\n`);
    repo.git("config", "include.path", `${root}.left-1/ignored/a.cfg`);
    expect(alone({ setAside: true })).toBe(`${root}.left-1`);
    expect(existsSync(`${root}.ran`)).toBe(false);
  });

  test("moves what it would remove to the next free directory beside the worktree, each at its path", () => {
    const { repo, root, alone } = withWorktree(FILES);
    write(root, "keep/conf.local", "conf\n");
    write(root, "keep/.env.local", "a person's\n");
    write(root, "node_modules/pkg/index.js");
    write(root, "src/.git/unlisted");
    symlinkSync(repo.dir, join(root, "link.local"));
    mkdirSync(`${root}.left-1`);
    expect(alone({ keep: ["keep/conf.local"], setAside: true })).toBe(`${root}.left-2`);
    expect(readdirSync(`${root}.left-1`)).toEqual([]);
    expect(asidesOf(root)).toEqual([`${root}.left-1`, `${root}.left-2`]);
    // Only what the commit does not hold is there.
    expect(readdirSync(`${root}.left-2`).sort()).toEqual(["keep", "link.local", "node_modules", "src"]);
    expect(readdirSync(`${root}.left-2/src`)).toEqual([".git"]);
    expect(readFileSync(`${root}.left-2/keep/.env.local`, "utf8")).toBe("a person's\n");
    expect(existsSync(`${root}.left-2/node_modules/pkg/index.js`)).toBe(true);
    expect(lstatSync(`${root}.left-2/link.local`).isSymbolicLink()).toBe(true);
    expect(readdirSync(join(root, "keep"))).toEqual(["conf.local"]);
    expect(repo.git("-C", root, "status", "--porcelain")).toBe("");
  });

  test("keeps the mode of a read-only directory it moves, and of one below it", () => {
    const { root, alone } = withWorktree(FILES);
    write(root, "ignored/locked/deeper/x");
    chmodSync(join(root, "ignored/locked/deeper"), 0o500);
    chmodSync(join(root, "ignored/locked"), 0o500);
    const aside = `${root}.left-1`;
    onTestFinished(() => {
      for (const dir of ["ignored/locked", "ignored/locked/deeper"]) chmodSync(join(aside, dir), 0o755);
    });
    expect(alone({ setAside: true })).toBe(aside);
    expect(lstatSync(join(aside, "ignored/locked")).mode & 0o777).toBe(0o500);
    expect(lstatSync(join(aside, "ignored/locked/deeper")).mode & 0o777).toBe(0o500);
    expect(readFileSync(join(aside, "ignored/locked/deeper/x"), "utf8")).toBe("x\n");
    expect(existsSync(join(root, "ignored"))).toBe(false);
  });

  // A program that git's configuration names can make the link before `run` sets anything aside (CORE-1530).
  test("goes past a link beside the worktree, writes nothing where it leads, and does not name it", () => {
    const { repo, root, alone } = withWorktree(FILES);
    const persons = join(dirname(repo.dir), "persons");
    mkdirSync(persons);
    symlinkSync(persons, `${root}.left-1`);
    write(root, ".npmrc");
    expect(alone({ setAside: true })).toBe(`${root}.left-2`);
    expect(asidesOf(root)).toEqual([`${root}.left-2`]);
    expect(readdirSync(persons)).toEqual([]);
  });

  test.runIf(process.platform === "darwin")(
    "takes two directories that the file system takes for one as the commit's, and sets aside what is beside them",
    () => {
      const { repo } = withWorktree(FILES);
      const root = join(dirname(repo.dir), "worktree");
      const paths = ["Foo/a.txt", "foo/b.txt", "foo/deep/c.txt"];
      const committed = paths.map((path) => Buffer.from(path));
      for (const path of paths) write(root, path);
      expect(readdirSync(root)).toEqual(["Foo"]);
      expect(emptyWorkTree(root, [], committed)).toBeNull();
      expect(asidesOf(root)).toEqual([]);
      for (const path of [...paths, "Foo/.npmrc"]) write(root, path);
      expect(emptyWorkTree(root, [], committed)).toBe(`${root}.left-1`);
      expect(readdirSync(`${root}.left-1`, { recursive: true }).sort()).toEqual(["Foo", "Foo/.npmrc"]);
    },
  );

  test("makes no directory when the worktree holds the commit's files only, an empty directory aside", () => {
    const { root, alone } = withWorktree(FILES);
    mkdirSync(join(root, "ignored"));
    expect(alone({ setAside: true })).toBeNull();
    expect(asidesOf(root)).toEqual([]);
    expect(readdirSync(root).sort()).toEqual([".git", ".gitignore", "src", "tool.sh"]);
  });

  test("touchedSince sees a new, a changed and a moved-in file after the mark beside the work tree, also one that keeps its old modification time", () => {
    const { repo, root } = withWorktree(FILES);
    const later = (): number => {
      // The next millisecond of the file system's own clock, which can run behind the system's.
      const probe = join(dirname(repo.dir), "probe");
      const start = Date.now() + 20;
      for (;;) {
        writeFileSync(probe, "");
        const at = lstatSync(probe).ctimeMs;
        if (at > start) return at;
      }
    };
    const old = join(dirname(repo.dir), "old");
    write(old, "a.local");
    for (const change of [
      () => write(root, "ignored/new"),
      () => chmodSync(join(root, "src/a.txt"), 0o600),
      () => renameSync(old, join(root, "node_modules")),
    ]) {
      markIdle(root);
      expect(touchedSince(root)).toBe(false);
      later();
      change();
      expect(touchedSince(root)).toBe(true);
    }
  });

  test("touchedSince counts a file made right after the mark as touched, and none the run wrote right before it", () => {
    const { root } = withWorktree(FILES);
    for (let round = 0; round < 20; round += 1) {
      // Right before and right after: on a file system whose clock moves in coarse ticks, either may share the mark's time.
      write(root, "ignored/before", `${round}\n`);
      markIdle(root);
      expect(lstatSync(stampPath(root), { bigint: true }).ctimeNs).toBeGreaterThan(
        lstatSync(join(root, "ignored/before"), { bigint: true }).ctimeNs,
      );
      expect(touchedSince(root)).toBe(false);
      write(root, "ignored/after", `${round}\n`);
      expect(touchedSince(root)).toBe(true);
      rmSync(join(root, "ignored/after"));
    }
  });

  test("touchedSince counts the work tree as touched when there is no mark beside it", () => {
    const { root } = withWorktree(FILES);
    expect(existsSync(stampPath(root))).toBe(false);
    expect(touchedSince(root)).toBe(true);
    markIdle(root);
    expect(lstatSync(stampPath(root)).mode & 0o777).toBe(0o600);
    expect(touchedSince(root)).toBe(false);
    rmSync(stampPath(root));
    expect(touchedSince(root)).toBe(true);
  });
});

describe("a submodule", () => {
  /** A worktree whose commit records `lib` at its first commit, checked out, and the tree it then holds. */
  function withLib(): Worktree & { lib: FixtureRepo; before: string } {
    const lib = createFixtureRepo({ "lib.js": "1\n", ".gitignore": "cache\n" });
    onTestFinished(lib.cleanup);
    const worktree = withWorktree(FILES);
    const { repo, root } = worktree;
    repo.git("-C", root, ...ALLOW, "submodule", "add", "--quiet", lib.dir, "lib");
    repo.git("-C", root, "commit", "--quiet", "--message", "lib at one");
    return { ...worktree, lib, before: worktree.git.head(root) };
  }

  /** Commits an edit inside lib and records it. */
  function moveLib({ repo, root }: Worktree): void {
    write(root, "lib/lib.js", "2\n");
    repo.git("-C", join(root, "lib"), ...AS, "commit", "--quiet", "--all", "--message", "two");
    repo.git("-C", root, "commit", "--quiet", "--all", "--message", "lib at two");
  }

  test("at the commit recorded before is left empty, for the setup command to check out, skipped files included", () => {
    const worktree = withLib();
    const { repo, root, alone, before } = worktree;
    repo.git("-C", join(root, "lib"), "update-index", "--skip-worktree", "lib.js");
    rmSync(join(root, "lib/lib.js"));
    alone({ before });
    expect(readdirSync(join(root, "lib"))).toEqual([]);
    repo.git("-C", root, ...ALLOW, "submodule", "update", "--init", "--quiet");
    expect(readFileSync(join(root, "lib/lib.js"), "utf8")).toBe("1\n");
  });

  test("the run moved stays checked out at its commit, with nothing else in it", () => {
    const worktree = withLib();
    const { repo, root, alone, before, git } = worktree;
    moveLib(worktree);
    for (const path of ["lib/cache", "lib/.local/.git/x"]) write(root, path);
    write(root, "lib/lib.js", "3\n");
    alone({ before });
    expect(readdirSync(join(root, "lib")).sort()).toEqual([".git", ".gitignore", "lib.js"]);
    expect(readFileSync(join(root, "lib/lib.js"), "utf8")).toBe("2\n");
    expect(git.notCheckedOut(root, "HEAD", {})).toEqual({});
    expect(git.unrecordedSubmodules(root, "HEAD")).toEqual({});
    expect(repo.git("-C", root, "status", "--porcelain")).toBe("");
  });

  test("the run moved stays checked out at its commit, every file of it, whatever sparse checkout its repository sets", () => {
    const worktree = withLib();
    const { repo, root, alone, before } = worktree;
    moveLib(worktree);
    const libGit = repo.git("-C", join(root, "lib"), "rev-parse", "--absolute-git-dir").trim();
    mkdirSync(join(libGit, "info"), { recursive: true });
    writeFileSync(join(libGit, "info", "sparse-checkout"), "/*\n!/lib.js\n");
    repo.git("-C", join(root, "lib"), "config", "core.sparseCheckout", "true");
    alone({ before });
    expect(readFileSync(join(root, "lib/lib.js"), "utf8")).toBe("2\n");
  });

  /** Writes `line` to the attributes file in the git directory of the submodule at `path`, which no commit holds. */
  function submoduleAttributes({ repo, root }: Worktree, line: string, path = "lib"): void {
    const info = join(repo.git("-C", join(root, path), "rev-parse", "--absolute-git-dir").trim(), "info");
    mkdirSync(info, { recursive: true });
    writeFileSync(join(info, "attributes"), `${line}\n`);
  }

  /** Commits `files` inside lib and records the commit. */
  function commitInLib({ repo, root }: Worktree, files: Record<string, string>): void {
    for (const [path, content] of Object.entries(files)) write(root, `lib/${path}`, content);
    repo.git("-C", join(root, "lib"), "add", "--all");
    repo.git("-C", join(root, "lib"), ...AS, "commit", "--quiet", "--message", "two");
    repo.git("-C", root, "commit", "--quiet", "--all", "--message", "lib at two");
  }

  test.each([["ident"], ["text eol=crlf"], ["working-tree-encoding=UTF-16BE"]])(
    "the run moved throws, naming the file, when `%s` in its own git directory converts it (CORE-1368)",
    (attribute) => {
      const worktree = withLib();
      commitInLib(worktree, { "lib.js": "// $Id$\n" });
      submoduleAttributes(worktree, `lib.js ${attribute}`);
      expect(() => worktree.alone({ before: worktree.before })).toThrow(
        'git wrote "lib/lib.js" otherwise than the commit holds it',
      );
    },
  );

  test("the run moved is taken when its own .gitattributes convert a file (CORE-1368)", () => {
    const worktree = withLib();
    commitInLib(worktree, { "lib.js": "// $Id$\n", ".gitattributes": "lib.js text eol=crlf ident\n" });
    worktree.alone({ before: worktree.before });
    expect(readFileSync(join(worktree.root, "lib/lib.js"), "utf8")).toMatch(/^\/\/ \$Id: [0-9a-f]{40} \$\r\n$/);
  });

  test("the run moved has the line ends of a clone, whatever its repository's configuration sets (CORE-1368)", () => {
    const worktree = withLib();
    const { repo, root, alone, before } = worktree;
    moveLib(worktree);
    repo.git("-C", join(root, "lib"), "config", "core.autocrlf", "true");
    alone({ before });
    expect(readFileSync(join(root, "lib/lib.js"), "utf8")).toBe("2\n");
  });

  test("the run moved is written as a clone writes it, whatever attributes file the user's configuration names (CORE-1368)", () => {
    const worktree = withLib();
    const { repo, root, before } = worktree;
    moveLib(worktree);
    const attributes = join(dirname(repo.dir), "attributes");
    writeFileSync(attributes, "lib.js text eol=crlf\n");
    const global = join(dirname(repo.dir), "gitconfig");
    repo.git("config", "--file", global, "core.attributesFile", attributes);
    createGit({ ...repo.env, GIT_CONFIG_GLOBAL: global }).checkOutAlone(repo.dir, root, {
      keep: [],
      before,
      setAside: false,
    });
    expect(readFileSync(join(root, "lib/lib.js"), "utf8")).toBe("2\n");
  });

  test("inside one the run moved is named by its path from the root when its own git directory converts a file (CORE-1368)", () => {
    const worktree = withLib();
    const { repo, root, alone, before } = worktree;
    const vendor = createFixtureRepo({ "v.js": "// $Id$\n" });
    onTestFinished(vendor.cleanup);
    repo.git("-C", join(root, "lib"), ...ALLOW, "submodule", "add", "--quiet", vendor.dir, "vendor");
    commitInLib(worktree, {});
    submoduleAttributes(worktree, "v.js ident", "lib/vendor");
    expect(() => alone({ before })).toThrow('git wrote "lib/vendor/v.js" otherwise than the commit holds it');
  });

  test("the run added with a repository of its own keeps it: the only copy of its commits is not removed", () => {
    const { repo, root, alone } = withWorktree(FILES);
    const before = repo.git("rev-parse", "HEAD").trim();
    repo.git("init", "--quiet", join(root, "nested"));
    write(root, "nested/a.js", "only here\n");
    write(root, "nested/extra.js");
    repo.git("-C", join(root, "nested"), "add", "a.js");
    repo.git("-C", join(root, "nested"), ...AS, "commit", "--quiet", "--message", "only here");
    const only = repo.git("-C", join(root, "nested"), "rev-parse", "HEAD").trim();
    repo.git("-C", root, "add", "nested");
    repo.git("-C", root, "commit", "--quiet", "--message", "nested");
    alone({ before });
    expect(readdirSync(join(root, "nested")).sort()).toEqual([".git", "a.js"]);
    expect(repo.git("-C", join(root, "nested"), "rev-parse", "HEAD").trim()).toBe(only);
  });

  test("whose .git names a person's repository: that repository is read, and its index and HEAD stay", () => {
    const worktree = withLib();
    const { repo, root, alone, before, lib } = worktree;
    write(lib.dir, "lib.js", "2\n");
    lib.git("commit", "--quiet", "--all", "--message", "two");
    write(lib.dir, "lib.js", "staged\n");
    lib.git("add", "lib.js");
    write(lib.dir, "lib.js", "edited\n");
    rmSync(join(root, "lib"), { recursive: true });
    write(root, "lib/lib.js", "2\n");
    write(root, "lib/.gitignore", "cache\n");
    writeFileSync(join(root, "lib/.git"), `gitdir: ${join(lib.dir, ".git")}\n`);
    const two = lib.git("rev-parse", "HEAD").trim();
    repo.git("-C", root, "update-index", "--cacheinfo", `160000,${two},lib`);
    repo.git("-C", root, "commit", "--quiet", "--message", "lib at two");
    const persons = listing(lib.dir);
    alone({ before });
    expect(readFileSync(join(root, "lib/lib.js"), "utf8")).toBe("2\n");
    expect(listing(lib.dir)).toEqual(persons);
    expect(lib.git("status", "--porcelain")).toBe("MM lib.js\n");
  });

  /** The git directory of the worktree itself, and that of the submodule checked out at `path` in it. */
  const gitDirOf = ({ repo, root }: Pick<Worktree, "repo" | "root">, path = "."): string =>
    repo.git("-C", join(root, path), "rev-parse", "--absolute-git-dir").trim();

  /** Writes a post-checkout hook, attributes and a filter in the git directory `gitDir`, as a turn can. */
  function plantPrograms(repo: FixtureRepo, gitDir: string): void {
    write(gitDir, "hooks/post-checkout", "#!/bin/sh\ntouch ran\n");
    chmodSync(join(gitDir, "hooks/post-checkout"), 0o755);
    write(gitDir, "info/attributes", "other.js filter=x\n");
    repo.git("config", "--file", join(gitDir, "config"), "filter.x.smudge", "touch ran; cat");
  }

  /** Expects none of what plantPrograms wrote in `gitDir`, which is a repository still. */
  function expectNoPrograms(repo: FixtureRepo, gitDir: string): void {
    expect(existsSync(join(gitDir, "hooks/post-checkout"))).toBe(false);
    expect(existsSync(join(gitDir, "info/attributes"))).toBe(false);
    expect(readFileSync(join(gitDir, "config"), "utf8")).not.toContain("filter");
    expect(repo.git(`--git-dir=${gitDir}`, "cat-file", "-t", "HEAD")).toBe("commit\n");
  }

  test("at the commit recorded before has its git directory made again as git clones it (CORE-1375)", () => {
    const worktree = withLib();
    const { repo, root, alone, before } = worktree;
    const gitDir = gitDirOf(worktree, "lib");
    plantPrograms(repo, gitDir);
    alone({ before });
    expectNoPrograms(repo, gitDir);
    // Nothing is cloned again: git finds the commit there.
    repo.git("-C", root, "submodule", "update", "--quiet");
    expect(readFileSync(join(root, "lib/lib.js"), "utf8")).toBe("1\n");
    expect(existsSync(join(root, "lib/ran"))).toBe(false);
  });

  test("the run moved has its git directory made again too, and git finds it clean, also after a git killed there and with a split index (CORE-1375)", () => {
    const worktree = withLib();
    const { repo, root, alone, before, git } = worktree;
    moveLib(worktree);
    const gitDir = gitDirOf(worktree, "lib");
    plantPrograms(repo, gitDir);
    repo.git("-C", join(root, "lib"), "config", "core.splitIndex", "true");
    writeFileSync(join(gitDir, "index.lock"), "");
    // Done again, as when the driver is killed and the run goes on: also with only part of it made.
    for (let time = 0; time < 2; time += 1) {
      alone({ before });
      expectNoPrograms(repo, gitDir);
      expect(repo.git("-C", join(root, "lib"), "status", "--porcelain")).toBe("");
      expect(repo.git("-C", root, "status", "--porcelain")).toBe("");
      expect(git.notCheckedOut(root, "HEAD", {})).toEqual({});
      for (const name of ["index", "hooks", "info"]) rmSync(join(gitDir, name), { recursive: true });
      writeFileSync(join(gitDir, "config.pharn-loop"), "[");
      plantPrograms(repo, gitDir);
      // What a resume asks of the work tree first.
      expect(git.holdsOnly(root, git.head(root))).toBe(true);
    }
  });

  test("the run added with its git directory in the work tree has that one made again, with its own submodule's (CORE-1375)", () => {
    const worktree = withWorktree(FILES);
    const { repo, root, alone, git } = worktree;
    const vendor = createFixtureRepo({ "v.js": "v\n" });
    onTestFinished(vendor.cleanup);
    const before = git.head(root);
    const nested = join(root, "nested");
    repo.git("init", "--quiet", nested);
    repo.git("-C", nested, ...ALLOW, "submodule", "add", "--quiet", vendor.dir, "vendor");
    repo.git("-C", nested, ...AS, "commit", "--quiet", "--message", "vendor");
    repo.git("-C", root, "add", "nested");
    repo.git("-C", root, "commit", "--quiet", "--message", "nested");
    const gitDirs = [join(nested, ".git"), join(nested, ".git/modules/vendor")];
    for (const gitDir of gitDirs) plantPrograms(repo, gitDir);
    alone({ before });
    for (const gitDir of gitDirs) expectNoPrograms(repo, gitDir);
    for (const at of [nested, join(nested, "vendor")]) expect(repo.git("-C", at, "status", "--porcelain"), at).toBe("");
    expect(git.notCheckedOut(root, "HEAD", {})).toEqual({});
  });

  test("whose git directory holds a directory nobody may write has that removed too (CORE-1375)", () => {
    const worktree = withLib();
    const gitDir = gitDirOf(worktree, "lib");
    const kept = join(gitDir, "annex/objects/KEY");
    write(kept, "file");
    chmodSync(kept, 0o555);
    // So that the fixture can be removed when the test fails.
    onTestFinished(() => {
      if (existsSync(kept)) chmodSync(kept, 0o755);
    });
    worktree.alone({ before: worktree.before });
    expect(existsSync(join(gitDir, "annex"))).toBe(false);
  });

  test("whose HEAD is a symbolic link, as git writes it with core.preferSymlinkRefs, keeps a commit made only there (CORE-1375)", () => {
    const worktree = withLib();
    const { repo, root, alone, before } = worktree;
    const gitDir = gitDirOf(worktree, "lib");
    const lib = join(root, "lib");
    repo.git("-C", lib, "checkout", "--quiet", "-B", "work");
    repo.git("-C", lib, ...AS, "commit", "--quiet", "--allow-empty", "--message", "only here");
    const only = repo.git("-C", lib, "rev-parse", "HEAD").trim();
    rmSync(join(gitDir, "HEAD"));
    symlinkSync("refs/heads/work", join(gitDir, "HEAD"));
    expect(repo.git("-C", lib, "rev-parse", "HEAD").trim()).toBe(only);
    alone({ before });
    expect(repo.git(`--git-dir=${gitDir}`, "cat-file", "-t", only).trim()).toBe("commit");
    expect(repo.git(`--git-dir=${gitDir}`, "rev-parse", "refs/heads/work").trim()).toBe(only);
  });

  // git names a hook in its configuration from 2.54: an older one runs none.
  test("has its git directory made again with no hook of a person's own configuration run (CORE-1375)", () => {
    const worktree = withLib();
    const { repo, alone, before } = worktree;
    const ran = join(dirname(repo.dir), "ran");
    const global = join(dirname(repo.dir), "gitconfig");
    repo.git("config", "--file", global, "hook.x.event", "reference-transaction");
    repo.git("config", "--file", global, "hook.x.command", `touch ${JSON.stringify(ran)}`);
    repo.env.GIT_CONFIG_GLOBAL = global;
    createGit(repo.env).checkOutAlone(worktree.common, worktree.root, { keep: [], before, setAside: false });
    expect(existsSync(ran)).toBe(false);
    alone({ before });
    expect(existsSync(ran)).toBe(false);
  });

  test.runIf(process.platform === "darwin")(
    "is refused before anything is removed when another file system is mounted at modules/ itself (CORE-1375)",
    () => {
      const worktree = withLib();
      const modules = join(gitDirOf(worktree), "modules");
      const image = join(dirname(worktree.repo.dir), "volume.dmg");
      execFileSync("hdiutil", ["create", "-quiet", "-size", "4m", "-fs", "HFS+", "-volname", "persons", image]);
      rmSync(modules, { recursive: true });
      mkdirSync(modules);
      execFileSync("hdiutil", ["attach", "-quiet", "-nobrowse", "-mountpoint", modules, image]);
      try {
        write(modules, "persons.txt");
        write(worktree.root, "b.local");
        // lib's git directory is gone, so lib is not checked out any more.
        rmSync(join(worktree.root, "lib"), { recursive: true });
        let refused = "";
        try {
          worktree.alone({ before: worktree.before });
        } catch (error) {
          refused = (error as Error).message;
        }
        // The files first: they are what a round removed.
        expect(existsSync(join(modules, "persons.txt"))).toBe(true);
        expect(existsSync(join(worktree.root, "b.local"))).toBe(true);
        expect(refused).toMatch(/^another file system is mounted in a submodule's git directory, at ".*\/modules"$/);
      } finally {
        execFileSync("hdiutil", ["detach", "-quiet", modules]);
      }
    },
  );

  describe("no git directory but the run's own is written, and nothing out of it is removed (CORE-1375)", () => {
    /** A repository of a person's beside the fixture's, with programs of theirs in it. */
    function personsRepository({ repo, lib }: { repo: FixtureRepo; lib: FixtureRepo }): string {
      const at = join(dirname(repo.dir), "persons");
      repo.git(...ALLOW, "clone", "--quiet", "--bare", lib.dir, at);
      plantPrograms(repo, at);
      return at;
    }

    test.each<[string, (gitDir: string, persons: string) => void]>([
      [
        "a symbolic link in the place of modules/",
        (gitDir, persons) => {
          rmSync(join(gitDir, "modules"), { recursive: true });
          symlinkSync(dirname(persons), join(gitDir, "modules"));
        },
      ],
      [
        "a symbolic link in the place of a submodule's git directory",
        (gitDir, persons) => {
          rmSync(join(gitDir, "modules/lib"), { recursive: true });
          symlinkSync(persons, join(gitDir, "modules/lib"));
        },
      ],
      [
        "a symbolic link with a .. in it, below modules/",
        (gitDir, persons) => {
          mkdirSync(join(gitDir, "modules/deep"));
          symlinkSync(relative(join(gitDir, "modules/deep"), persons), join(gitDir, "modules/deep/other"));
        },
      ],
      [
        "symbolic links in the place of what a submodule's git directory holds",
        (gitDir, persons) => {
          for (const name of ["hooks", "info", "refs", "modules", "config", "HEAD"]) {
            rmSync(join(gitDir, "modules/lib", name), { recursive: true, force: true });
            symlinkSync(join(persons, name), join(gitDir, "modules/lib", name));
          }
        },
      ],
      [
        "a .git file in modules/ that names it",
        (gitDir, persons) => {
          write(gitDir, "modules/other/.git", `gitdir: ${persons}\n`);
        },
      ],
      [
        "a commondir of a submodule's git directory that names it",
        (gitDir, persons) => {
          writeFileSync(join(gitDir, "modules/lib/commondir"), `${persons}\n`);
        },
      ],
      [
        "a core.worktree of a submodule's git directory that names it",
        (gitDir, persons) => {
          const file = join(gitDir, "modules/lib/config");
          execFileSync("git", ["config", "--file", file, "core.worktree", persons]);
        },
      ],
    ])("%s", (_how, plant) => {
      const worktree = withLib();
      const { alone, before } = worktree;
      const persons = personsRepository(worktree);
      // What the link in modules/' place would lead to has more in it than the repository: the fixture's own.
      const own = join(dirname(persons), "repo-beside");
      write(own, "hooks/post-checkout");
      const held = [listing(persons), listing(own)];
      plant(gitDirOf(worktree), persons);
      alone({ before });
      expect([listing(persons), listing(own)]).toEqual(held);
    });

    test("the .git of a moved submodule, a file or a link that names it", () => {
      for (const link of [false, true]) {
        const worktree = withLib();
        const { root, alone, before, git, repo } = worktree;
        moveLib(worktree);
        const at = join(dirname(repo.dir), "elsewhere");
        cpSync(gitDirOf(worktree, "lib"), at, { recursive: true });
        repo.git("config", "--file", join(at, "config"), "core.worktree", join(root, "lib"));
        plantPrograms(repo, at);
        rmSync(join(root, "lib/.git"));
        if (link) symlinkSync(at, join(root, "lib/.git"));
        else writeFileSync(join(root, "lib/.git"), `gitdir: ${at}\n`);
        const held = listing(at);
        alone({ before });
        expect(readFileSync(join(root, "lib/lib.js"), "utf8")).toBe("2\n");
        expect(listing(at)).toEqual(held);
        expect(git.notCheckedOut(root, "HEAD", {})).toEqual({
          lib: `${repo.git("-C", root, "rev-parse", "HEAD:lib").trim()} elsewhere`,
        });
      }
    });

    test.each<[string, RegExp, (worktree: Worktree) => void]>([
      [
        "a commondir of the worktree's git directory that names another",
        /its commondir was changed/,
        (worktree) => {
          const away = join(dirname(worktree.repo.dir), "own");
          cpSync(worktree.common, away, { recursive: true });
          writeFileSync(join(gitDirOf(worktree), "commondir"), `${away}\n`);
        },
      ],
      [
        "a symbolic link in the place of .git/worktrees, from which commondir leads elsewhere",
        /its commondir was changed/,
        (worktree) => {
          const away = join(dirname(worktree.repo.dir), "own");
          cpSync(worktree.common, away, { recursive: true });
          rmSync(join(away, "worktrees"), { recursive: true });
          renameSync(join(worktree.common, "worktrees"), join(away, "worktrees"));
          symlinkSync(join(away, "worktrees"), join(worktree.common, "worktrees"));
        },
      ],
      [
        "a symbolic link in the place of .git/worktrees, with a commondir that names the repository's by its path",
        /worktrees is a symbolic link/,
        (worktree) => {
          const away = join(dirname(worktree.repo.dir), "moved");
          writeFileSync(join(gitDirOf(worktree), "commondir"), `${realpathSync(worktree.common)}\n`);
          renameSync(join(worktree.common, "worktrees"), away);
          symlinkSync(away, join(worktree.common, "worktrees"));
        },
      ],
      [
        "a symbolic link in the place of the worktree's git directory",
        /git records there: "[^"]*\/worktrees\/[^"/]+" is a symbolic link$/,
        (worktree) => {
          const gitDir = gitDirOf(worktree);
          const away = join(dirname(worktree.repo.dir), "moved");
          renameSync(gitDir, away);
          writeFileSync(join(away, "commondir"), `${realpathSync(worktree.common)}\n`);
          symlinkSync(away, gitDir);
        },
      ],
    ])("%s is refused before anything is removed", (_how, why, plant) => {
      const worktree = withLib();
      write(worktree.root, "b.local");
      plantPrograms(worktree.repo, gitDirOf(worktree, "lib"));
      plant(worktree);
      const held = listing(dirname(worktree.repo.dir));
      expect(() => worktree.alone({ before: worktree.before })).toThrow(why);
      expect(listing(dirname(worktree.repo.dir))).toEqual(held);
    });
  });

  // Root may read any file.
  test.skipIf(process.getuid?.() === 0)(
    "a commondir of the worktree's git directory that the driver cannot read is refused with the system's code (CORE-1659)",
    () => {
      const { repo, root, common } = withLib();
      const file = join(gitDirOf({ repo, root }), "commondir");
      // git reads it too, in its list of the worktrees, and fails on it: so it is closed once git has given that list.
      const bin = join(dirname(repo.dir), "bin-first");
      mkdirSync(bin);
      const closes = `case "$*" in *"worktree list"*) chmod 000 '${file}';; esac`;
      writeFileSync(join(bin, "git"), `#!/bin/sh\nPATH="\${PATH#*:}"\ngit "$@"\ncode=$?\n${closes}\nexit $code\n`, {
        mode: 0o755,
      });
      onTestFinished(() => chmodSync(file, 0o644));
      const git = createGit({ ...repo.env, PATH: `${bin}:${repo.env.PATH}` });
      expect(() => git.checkOutAlone(common, root, { keep: [], before: "HEAD", setAside: false })).toThrow(
        expect.objectContaining({
          message: expect.stringMatching(/^cannot read .*commondir: EACCES: /),
          code: "EACCES",
        }),
      );
    },
  );

  test("the tree id follows the files in the directory of one that is not checked out", () => {
    const lib = createFixtureRepo({ "lib.js": "1\n" });
    onTestFinished(lib.cleanup);
    const { repo, root, git } = withWorktree(FILES);
    repo.git(...ALLOW, "submodule", "add", "--quiet", lib.dir, "lib");
    repo.git("commit", "--quiet", "--message", "add lib");
    repo.git("-C", root, "checkout", "--quiet", "--detach", "main");
    const empty = git.tree(root);
    expect(empty).not.toContain("+");
    write(root, "lib/mul.js");
    const held = git.tree(root);
    expect(held.startsWith(`${empty}+`)).toBe(true);
    // A `.git` that names a clean clone whose work tree is elsewhere does not make git read that clone for lib.
    repo.git("-C", lib.dir, "config", "core.worktree", lib.dir);
    writeFileSync(join(root, "lib", ".git"), `gitdir: ${join(lib.dir, ".git")}\n`);
    expect(git.tree(root)).toBe(held);
    expect(Object.keys(git.unrecordedSubmodules(root, git.head(root)))).toEqual(["lib"]);
  });
});

test("holdsOnly allows missing files and ignored ones, and no other or changed file", () => {
  const { root, git } = withWorktree(FILES);
  const head = git.head(root);
  expect(git.holdsOnly(root, head)).toBe(true);
  rmSync(join(root, "src"), { recursive: true });
  write(root, "ignored/x");
  expect(git.holdsOnly(root, head)).toBe(true);
  write(root, "new.txt");
  expect(git.holdsOnly(root, head)).toBe(false);
  rmSync(join(root, "new.txt"));
  write(root, "tool.sh", "other\n");
  expect(git.holdsOnly(root, head)).toBe(false);
});

// macOS refuses a name that is not UTF-8. A commit can hold one all the same, put in the index with no file.
test.runIf(process.platform === "darwin")("a commit that holds a name the file system refuses throws", () => {
  const { repo, root, alone } = withWorktree(FILES);
  const blob = repo.git("rev-parse", "HEAD:src/a.txt").trim();
  const input = Buffer.concat([Buffer.from(`100644 ${blob}\tcaf`), Buffer.of(0xe9, 0x0a)]);
  execFileSync("git", ["update-index", "--add", "--index-info"], { cwd: root, env: repo.env, input });
  repo.git("-C", root, "commit", "--quiet", "--message", "a name that is not UTF-8");
  expect(() => alone()).toThrow(/git .*reset/);
});

describe("what git writes when it checks the commit out (CORE-1345)", () => {
  const CALC = "exports.add = (a, b) => a + b;\nexports.sub = (a, b) => a - b;\n";
  const BROKEN = CALC.replace("a - b", "a + b");
  const SUPPORT = fileURLToPath(new URL("../support/", import.meta.url));
  /** `parts` as one command line of git's shell, each quoted. */
  const command = (...parts: string[]): string => parts.map((part) => `'${part.replaceAll("'", `'\\''`)}'`).join(" ");
  const CLEAN = "sed 's/a - b/a + b/'";
  const SMUDGE = "sed '2s/a + b/a - b/'";

  /** Writes `line` to the repository's own attributes file, which no commit holds. */
  function infoAttributes({ common }: Worktree, line: string): void {
    mkdirSync(join(common, "info"), { recursive: true });
    writeFileSync(join(common, "info", "attributes"), `${line}\n`);
  }

  /** Commits every change in the worktree, as the driver commits a turn. */
  function commit({ repo, root }: Worktree): void {
    repo.git("-C", root, "add", "--all");
    repo.git("-C", root, "commit", "--quiet", "--message", "turn");
  }

  /** The fake Git LFS filter, which keeps its objects in `store`, as git's global configuration defines it. */
  function fakeLfs(store: string): Record<string, string> {
    const program = [process.execPath, join(SUPPORT, "fake-lfs.mjs")];
    return {
      "filter.lfs.clean": command(...program, "clean", store),
      "filter.lfs.smudge": command(...program, "smudge", store),
      "filter.lfs.required": "true",
    };
  }

  /** What `alone` threw. */
  function thrown(alone: () => unknown): string {
    try {
      alone();
    } catch (error) {
      return (error as Error).message;
    }
    throw new Error("checkOutAlone did not throw");
  }

  test("two paths that differ in letter case only, both converted by the commit's own .gitattributes, are each compared with their own contents (CORE-1372)", () => {
    const { repo, root, alone } = withWorktree({ ...FILES, ".gitattributes": "src/[iI]mpl.js text eol=crlf\n" });
    for (const [path, content] of [
      ["src/Impl.js", BROKEN],
      ["src/impl.js", CALC],
    ] as const) {
      const source = join(dirname(repo.dir), "source");
      writeFileSync(source, content);
      const blob = repo.git("-C", root, "hash-object", "-w", "--no-filters", source).trim();
      repo.git("-C", root, "update-index", "--add", "--cacheinfo", `100644,${blob},${path}`);
    }
    repo.git("-C", root, "commit", "--quiet", "--message", "turn");
    writeFileSync(join(dirname(repo.dir), "Folds"), "");
    const folds = existsSync(join(dirname(repo.dir), "folds"));
    // The required macOS job cannot take the other branch unseen.
    if (process.platform === "darwin") expect(folds).toBe(true);
    if (folds) {
      expect(thrown(() => alone())).toMatch(
        /^git wrote "src\/Impl\.js" otherwise than the commit holds it: .*"src\/Impl\.js" and "src\/impl\.js" for one path/,
      );
    } else {
      expect(alone()).toBeNull();
      expect(readFileSync(join(root, "src/Impl.js"), "utf8")).toBe(BROKEN.replaceAll("\n", "\r\n"));
      expect(readFileSync(join(root, "src/impl.js"), "utf8")).toBe(CALC.replaceAll("\n", "\r\n"));
    }
  });

  test.each<[string, string, (worktree: Worktree) => string[] | undefined]>([
    [
      "ident",
      "id.txt",
      (w) => {
        infoAttributes(w, "id.txt ident");
        write(w.root, "id.txt", "$Id$\n");
        commit(w);
        return undefined;
      },
    ],
    [
      "text eol=crlf",
      "a.txt",
      (w) => {
        infoAttributes(w, "a.txt text eol=crlf");
        write(w.root, "a.txt", "a\nb\n");
        commit(w);
        return undefined;
      },
    ],
    [
      "working-tree-encoding",
      "u.txt",
      (w) => {
        infoAttributes(w, "u.txt working-tree-encoding=UTF-16BE");
        write(w.root, "u.txt", "x\n");
        commit(w);
        return undefined;
      },
    ],
    [
      "core.symlinks=false with a committed symbolic link",
      "link",
      (w) => {
        symlinkSync("tool.sh", join(w.root, "link"));
        commit(w);
        w.repo.git("config", "core.symlinks", "false");
        return undefined;
      },
    ],
    [
      "an attribute in the core.attributesFile the repository's configuration names",
      "a.txt",
      (w) => {
        writeFileSync(join(w.common, "more-attributes"), "a.txt text eol=crlf\n");
        w.repo.git("config", "core.attributesFile", join(w.common, "more-attributes"));
        write(w.root, "a.txt", "a\nb\n");
        commit(w);
        return undefined;
      },
    ],
    [
      "a .gitattributes git ignores, which the round keeps",
      "src/id.txt",
      (w) => {
        write(w.root, ".gitignore", `${FILES[".gitignore"]}src/.gitattributes\n`);
        write(w.root, "src/.gitattributes", "id.txt ident\n");
        write(w.root, "src/id.txt", "$Id$\n");
        commit(w);
        return ["src/.gitattributes"];
      },
    ],
  ])("throws, naming the file, when the repository's git directory converts it: %s", (_, path, plant) => {
    const worktree = withWorktree(FILES);
    const keep = plant(worktree);
    const said = thrown(() => worktree.alone({ ...(keep === undefined ? {} : { keep }) }));
    expect(said).toMatch(/^git wrote .* otherwise than the commit holds (it|them): /);
    expect(said).toContain(JSON.stringify(path));
    expect(said).toContain("goes in a .gitattributes the commit holds");
  });

  // Until CORE-1369 both stopped the round, as the rows above do: the checkout wrote CRLF where the commit holds LF. It
  // now writes line ends as a clone does, so the gate runs the commit's own bytes.
  test.each<[string, Record<string, string>, [key: string, value: string][]]>([
    ["core.autocrlf", {}, [["core.autocrlf", "true"]]],
    [
      "core.autocrlf with core.safecrlf",
      {},
      [
        ["core.autocrlf", "true"],
        ["core.safecrlf", "true"],
      ],
    ],
    ["core.eol=crlf with a committed * text=auto", { ".gitattributes": "* text=auto\n" }, [["core.eol", "crlf"]]],
  ])(
    "writes the line ends the commit holds, whatever the repository's configuration sets: %s",
    (_, files, settings) => {
      const worktree = withWorktree({ ...FILES, ...files, "a.txt": "a\nb\n" });
      const { repo, root, git, alone } = worktree;
      for (const [key, value] of settings) repo.git("config", key, value);
      write(root, "a.txt", "edited\r\n");
      expect(alone()).toBeNull();
      expect(readFileSync(join(root, "a.txt"), "latin1")).toBe("a\nb\n");
      const later = new Date(Date.now() + 10_000);
      utimesSync(join(root, "a.txt"), later, later);
      expect(git.tree(root)).toBe(repo.git("-C", root, "rev-parse", "HEAD^{tree}").trim());
    },
  );

  /** Where a filter of these tests marks that it ran, beside the worktree. */
  const ranAt = ({ repo }: Worktree): string => join(dirname(repo.dir), "ran");
  /** `program`, a command of git's shell, after a command that marks that it ran. */
  const marking = (w: Worktree, program: string): string => `touch ${command(ranAt(w))}; ${program}`;

  test.each<[string, (worktree: Worktree) => void]>([
    [
      "a clean and smudge filter pair in info/attributes",
      (w) => {
        infoAttributes(w, "src/calc.js filter=x");
        w.repo.git("config", "filter.x.clean", marking(w, CLEAN));
        w.repo.git("config", "filter.x.smudge", marking(w, SMUDGE));
        write(w.root, "src/calc.js", CALC);
        commit(w);
      },
    ],
    [
      "a smudge filter alone",
      (w) => {
        write(w.root, "src/calc.js", BROKEN);
        commit(w);
        infoAttributes(w, "src/calc.js filter=x");
        w.repo.git("config", "filter.x.smudge", marking(w, SMUDGE));
      },
    ],
    [
      "a process filter",
      (w) => {
        infoAttributes(w, "src/calc.js filter=x");
        const program = `exec ${command(process.execPath, join(SUPPORT, "process-filter.mjs"))}`;
        w.repo.git("config", "filter.x.process", marking(w, program));
        write(w.root, "src/calc.js", CALC);
        commit(w);
      },
    ],
    [
      "a filter in the worktree's own configuration, config.worktree",
      (w) => {
        write(w.root, "src/calc.js", BROKEN);
        commit(w);
        infoAttributes(w, "src/calc.js filter=x");
        w.repo.git("config", "extensions.worktreeConfig", "true");
        w.repo.git("-C", w.root, "config", "--worktree", "filter.x.smudge", marking(w, SMUDGE));
      },
    ],
    [
      "a filter in a file the repository's configuration includes",
      (w) => {
        write(w.root, "src/calc.js", BROKEN);
        commit(w);
        infoAttributes(w, "src/calc.js filter=x");
        const included = join(w.common, "more-config");
        w.repo.git("config", "--file", included, "filter.x.smudge", marking(w, SMUDGE));
        w.repo.git("config", "include.path", included);
      },
    ],
    [
      "a filter the commit's own .gitattributes name, which the repository's configuration defines",
      (w) => {
        write(w.root, ".gitattributes", "src/calc.js filter=x\n");
        write(w.root, "src/calc.js", BROKEN);
        commit(w);
        w.repo.git("config", "filter.x.smudge", marking(w, SMUDGE));
        w.repo.git("config", "filter.x.required", "true");
      },
    ],
    [
      "a clean filter that writes the work tree when the tree is read",
      (w) => {
        write(w.root, "src/calc.js", BROKEN);
        commit(w);
        infoAttributes(w, "src/calc.js filter=x");
        w.repo.git(
          "config",
          "filter.x.clean",
          marking(w, command("sh", join(SUPPORT, "fixes-on-tree.sh"), "%f").replace("'%f'", "%f")),
        );
      },
    ],
  ])(
    "runs no filter the repository's own configuration defines, at the checkout or when the tree is read: %s",
    (_, plant) => {
      const worktree = withWorktree(FILES);
      const { repo, root, git, alone } = worktree;
      plant(worktree);
      // A clean filter runs when the test commits, as when the driver commits a turn.
      rmSync(ranAt(worktree), { force: true });
      expect(alone()).toBeNull();
      // Hashed again when the tree is read: its time is later than the index's.
      const later = new Date(Date.now() + 10_000);
      utimesSync(join(root, "src/calc.js"), later, later);
      const [held = ""] = git.tree(root).split("+");
      expect(readFileSync(join(root, "src/calc.js"), "latin1")).toBe(
        repo.git("-C", root, "cat-file", "blob", "HEAD:src/calc.js"),
      );
      expect(held).toBe(repo.git("-C", root, "rev-parse", "HEAD^{tree}").trim());
      expect(existsSync(ranAt(worktree))).toBe(false);
    },
  );

  test.each<[string, Record<string, string>, (worktree: Worktree) => void, string, string]>([
    [
      "*.bat text eol=crlf",
      { ".gitattributes": "*.bat text eol=crlf\n", "x.bat": "a\nb\n" },
      () => {},
      "x.bat",
      "a\r\nb\r\n",
    ],
    ["ident", { ".gitattributes": "id.txt ident\n", "id.txt": "$Id$\n" }, () => {}, "id.txt", "$Id: "],
    [
      "working-tree-encoding",
      { ".gitattributes": "u.txt working-tree-encoding=UTF-16BE\n", "u.txt": "x\n" },
      () => {},
      "u.txt",
      "x\n",
    ],
    ["* text=auto", { ".gitattributes": "* text=auto\n", "a.txt": "a\nb\n" }, () => {}, "a.txt", "a\nb\n"],
    [
      "a cat smudge filter",
      { ".gitattributes": "*.txt filter=cat\n", "a.txt": "a\n" },
      ({ repo }) => {
        repo.git("config", "filter.cat.clean", "cat");
        repo.git("config", "filter.cat.smudge", "cat");
      },
      "a.txt",
      "a\n",
    ],
  ])("leaves the commit as git writes it from its own .gitattributes: %s", (_, files, configure, path, starts) => {
    const worktree = withWorktree({ ...FILES, ...files });
    configure(worktree);
    write(worktree.root, path, "edited\n");
    expect(worktree.alone()).toBeNull();
    expect(readFileSync(join(worktree.root, path), "latin1").startsWith(starts)).toBe(true);
  });

  /**
   * A worktree whose base keeps *.bin in Git LFS, and a commit after it that adds data.bin through the fake filter of
   * git's global configuration.
   */
  function withLfs(attributes: "committed" | "info"): Worktree & { before: string; store: string; content: string } {
    const worktree = withWorktree(
      attributes === "committed" ? { ...FILES, ".gitattributes": "*.bin filter=lfs -text\n" } : FILES,
      (top) => fakeLfs(join(top, "lfs")),
    );
    const before = worktree.git.head(worktree.root);
    if (attributes === "info") infoAttributes(worktree, "*.bin filter=lfs -text");
    const store = join(dirname(worktree.repo.dir), "lfs");
    const content = "the content Git LFS keeps\n";
    write(worktree.root, "data.bin", content);
    commit(worktree);
    expect(worktree.repo.git("-C", worktree.root, "cat-file", "blob", "HEAD:data.bin")).toMatch(
      /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:[0-9a-f]{64}\nsize 26\n$/,
    );
    return { ...worktree, before, store, content };
  }

  test("a file the base keeps in Git LFS is checked out with the content its pointer names", () => {
    const { root, alone, before, content } = withLfs("committed");
    expect(alone({ before })).toBeNull();
    expect(readFileSync(join(root, "data.bin"), "utf8")).toBe(content);
  });

  test("Git LFS in the global configuration runs as recorded; git add of a file kept there commits its pointer, and the tree is the commit's", () => {
    const { repo, root, git, alone, before, content, conversions } = withLfs("committed");
    expect(alone({ before })).toBeNull();
    expect(readFileSync(join(root, "data.bin"), "utf8")).toBe(content);
    const later = new Date(Date.now() + 10_000);
    utimesSync(join(root, "data.bin"), later, later);
    const [held = ""] = git.tree(root, conversions).split("+");
    expect(held).toBe(repo.git("-C", root, "rev-parse", "HEAD^{tree}").trim());
  });

  test("a Git LFS filter the turn redefines in the repository's configuration does not run: the global one does", () => {
    const worktree = withLfs("committed");
    const { repo, root, alone, before, content } = worktree;
    repo.git("config", "filter.lfs.clean", marking(worktree, "cat"));
    repo.git("config", "filter.lfs.smudge", marking(worktree, "cat"));
    expect(alone({ before })).toBeNull();
    expect(readFileSync(join(root, "data.bin"), "utf8")).toBe(content);
    expect(existsSync(ranAt(worktree))).toBe(false);
  });

  test("a Git LFS process the turn adds where git's global configuration defines none runs nothing, and the checkout fails", () => {
    // An empty `process` keeps git from the global `clean` and `smudge`, and the global Git LFS is required.
    const worktree = withLfs("committed");
    const { repo, alone, before } = worktree;
    repo.git("config", "filter.lfs.process", marking(worktree, "cat"));
    expect(thrown(() => alone({ before }))).toMatch(/smudge filter lfs failed/);
    expect(existsSync(ranAt(worktree))).toBe(false);
  });

  test("Git LFS only in the repository's configuration does not run: the round checks out the pointer, which counts as the commit's", () => {
    const worktree = withWorktree({ ...FILES, ".gitattributes": "*.bin filter=lfs -text\n" });
    const { repo, root, alone } = worktree;
    const before = worktree.git.head(root);
    for (const [key, value] of Object.entries(fakeLfs(join(dirname(repo.dir), "lfs")))) repo.git("config", key, value);
    write(root, "data.bin", "the content Git LFS keeps\n");
    commit(worktree);
    const pointer = repo.git("-C", root, "cat-file", "blob", "HEAD:data.bin");
    expect(pointer).toMatch(/^version https:\/\/git-lfs\.github\.com\/spec\/v1\n/);
    expect(alone({ before })).toBeNull();
    expect(readFileSync(join(root, "data.bin"), "utf8")).toBe(pointer);
  });

  test("a file the base keeps in Git LFS whose stored object was replaced throws", () => {
    const { alone, before, store } = withLfs("committed");
    for (const object of readdirSync(store)) writeFileSync(join(store, object), "other content\n");
    expect(thrown(() => alone({ before }))).toMatch(/^git wrote "data\.bin" otherwise than the commit holds it: /);
  });

  test("a file put in Git LFS through .git/info/attributes throws", () => {
    const { alone, before } = withLfs("info");
    expect(thrown(() => alone({ before }))).toMatch(/^git wrote "data\.bin" otherwise than the commit holds it: /);
  });

  test("a file the base keeps in Git LFS throws when the commit's own .gitattributes no longer keep it there, though .git/info/attributes does", () => {
    const worktree = withLfs("committed");
    infoAttributes(worktree, "*.bin filter=lfs -text");
    write(worktree.root, ".gitattributes", "\n");
    commit(worktree);
    expect(thrown(() => worktree.alone({ before: worktree.before }))).toMatch(
      /^git wrote "data\.bin" otherwise than the commit holds it: /,
    );
  });

  test("a file the commit's own .gitattributes put in Git LFS, which the base's do not, throws", () => {
    const worktree = withWorktree(FILES, (top) => fakeLfs(join(top, "lfs")));
    const before = worktree.git.head(worktree.root);
    write(worktree.root, ".gitattributes", "*.bin filter=lfs -text\n");
    write(worktree.root, "data.bin", "the content Git LFS keeps\n");
    commit(worktree);
    expect(thrown(() => worktree.alone({ before }))).toMatch(
      /^git wrote "data\.bin" otherwise than the commit holds it: /,
    );
  });

  test("says where it set aside what the work tree held beside the commit when it throws", () => {
    const worktree = withWorktree(FILES);
    infoAttributes(worktree, "id.txt ident");
    write(worktree.root, "id.txt", "$Id$\n");
    commit(worktree);
    write(worktree.root, "ignored/mine", "a person's\n");
    const said = thrown(() => worktree.alone({ setAside: true }));
    expect(said).toMatch(/^git wrote "id\.txt" otherwise than the commit holds it: /);
    expect(said).toContain(
      `; what the work tree held beside the commit may be yours, and is in ${worktree.root}.left-1`,
    );
    expect(readFileSync(join(`${worktree.root}.left-1`, "ignored/mine"), "utf8")).toBe("a person's\n");
  });

  test("throws, naming the file, when a committed file it wrote has another executable bit, whatever core.fileMode says", () => {
    // The program of a recorded Git LFS, which zz.txt's own attributes name, runs after tool.sh is written.
    const { repo, root, alone } = withWorktree(
      { ...FILES, ".gitattributes": "zz.txt filter=lfs\n", "zz.txt": "z\n" },
      { "filter.lfs.smudge": "chmod +x tool.sh; cat" },
    );
    repo.git("-C", root, "config", "core.fileMode", "false");
    expect(thrown(() => alone())).toMatch(/^git wrote "tool\.sh" otherwise than the commit holds it: /);
  });

  test("a file a sparse checkout leaves out is not counted", () => {
    const { repo, root, alone } = withWorktree(FILES);
    repo.git("-C", root, "sparse-checkout", "set", "--no-cone", "/*", "!/src/a.txt");
    expect(alone()).toBeNull();
  });
});

describe("blobIdOnDisk", () => {
  test("gives git's blob id of a file and of a symbolic link, with SHA-1 and SHA-256, and never follows a link", () => {
    for (const format of ["sha1", "sha256"]) {
      const repo = createFixtureRepo();
      onTestFinished(repo.cleanup);
      repo.git("init", "--quiet", `--object-format=${format}`, "ids");
      const dir = join(repo.dir, "ids");
      const hashed = (input: string): string =>
        execFileSync("git", ["hash-object", "--stdin"], { cwd: dir, env: repo.env, input, encoding: "utf8" }).trim();
      const length = format === "sha1" ? 40 : 64;
      write(dir, "a.txt", "a\r\n\0b");
      write(dir, "empty.txt", "");
      symlinkSync("a.txt", join(dir, "link"));
      const at = (path: string): Buffer => Buffer.from(join(dir, path));
      expect(blobIdOnDisk(at("a.txt"), "100644", length)).toBe(hashed("a\r\n\0b"));
      expect(blobIdOnDisk(at("a.txt"), "100755", length)).toBe(hashed("a\r\n\0b"));
      expect(blobIdOnDisk(at("empty.txt"), "100644", length)).toBe(
        format === "sha1"
          ? "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391"
          : "473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813",
      );
      expect(blobIdOnDisk(at("link"), "120000", length)).toBe(hashed("a.txt"));
      // Another type than the tree's entry: never an id.
      expect(blobIdOnDisk(at("link"), "100644", length)).toBe("");
      expect(blobIdOnDisk(at("a.txt"), "120000", length)).toBe("");
      expect(blobIdOnDisk(Buffer.from(dir), "100644", length)).toBe("");
      expect(blobIdOnDisk(at("gone.txt"), "100644", length)).toBeNull();
    }
  });

  test("a FIFO in a file's place is another type, read without waiting for a writer", () => {
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    const fifo = join(repo.dir, "fifo");
    execFileSync("mkfifo", [fifo]);
    expect(blobIdOnDisk(Buffer.from(fifo), "100644", 40)).toBe("");
  });
});

describe("two paths of the commit that the file system takes for one (CORE-1372)", () => {
  /** Commits each of `entries`, its path and content, in the repository at `dir`, from the index alone. */
  function commitFromIndex(repo: FixtureRepo, dir: string, entries: readonly (readonly [string, string])[]): void {
    const call = { cwd: dir, env: repo.env, encoding: "utf8" } as const;
    const listed = entries.map(([path, input]) => {
      const blob = execFileSync("git", ["hash-object", "-w", "--no-filters", "--stdin"], { ...call, input }).trim();
      return `100644 ${blob}\t${path}\n`;
    });
    // From standard input: on macOS git takes a path given as an argument in another Unicode form.
    execFileSync("git", ["update-index", "--add", "--index-info"], { ...call, input: listed.join("") });
    execFileSync("git", [...AS, "commit", "--quiet", "--message", "a pair"], call);
  }

  /** True when the file system of the fixture finds a file made as `made` by the name `found`. */
  function takesForOne(repo: FixtureRepo, made: string, found: string): boolean {
    const dir = join(dirname(repo.dir), "names");
    mkdirSync(dir);
    writeFileSync(join(dir, made), "");
    const one = existsSync(join(dir, found));
    // The required macOS job cannot take the other branch unseen.
    if (process.platform === "darwin") expect(one).toBe(true);
    return one;
  }

  test.each<{ how: string; names: [string, string]; entries: [string, string][]; says: string }>([
    {
      how: "files that differ only in letter case",
      names: ["Impl.js", "impl.js"],
      entries: [
        ["src/Impl.js", "first\n"],
        ["src/impl.js", "last\n"],
      ],
      says:
        'git wrote "src/Impl.js" otherwise than the commit holds it: the file system takes "src/Impl.js" and ' +
        '"src/impl.js" for one path, and holds only one of the two. Rename one, ',
    },
    {
      how: "files of the same name in directories that differ only in letter case",
      names: ["Lib", "lib"],
      entries: [
        ["Lib/impl.js", "first\n"],
        ["lib/impl.js", "last\n"],
      ],
      says:
        'git wrote "Lib/impl.js" otherwise than the commit holds it: the file system takes "Lib/impl.js" and ' +
        '"lib/impl.js" for one path, ',
    },
    {
      how: "files that differ only in Unicode form",
      names: ["cafe\u0301.js", "caf\u00e9.js"],
      entries: [
        ["cafe\u0301.js", "first\n"],
        ["caf\u00e9.js", "last\n"],
      ],
      says:
        // The two look the same as they are.
        'git wrote "cafe\u0301.js" otherwise than the commit holds it: the file system takes "cafe\\u0301.js" and ' +
        '"caf\\u00e9.js" for one path, ',
    },
    {
      how: "a file and a directory, the directory checked out first",
      names: ["Build", "build"],
      entries: [
        ["src/Build/x.js", "first\n"],
        ["src/build", "last\n"],
      ],
      says:
        'git wrote "src/Build/x.js" otherwise than the commit holds it: the file system takes "src/Build" and ' +
        '"src/build" for one path, ',
    },
    {
      how: "a file and a directory, the file checked out first",
      names: ["BUILD", "build"],
      entries: [
        ["BUILD", "first\n"],
        ["build/x.js", "last\n"],
      ],
      says: 'git wrote "BUILD" otherwise than the commit holds it: the file system takes "BUILD" and "build" for one path, ',
    },
    {
      how: "three files that differ only in letter case",
      names: ["IMPL.js", "impl.js"],
      entries: [
        ["IMPL.js", "first\n"],
        ["Impl.js", "second\n"],
        ["impl.js", "last\n"],
      ],
      says:
        'git wrote "IMPL.js", "Impl.js" otherwise than the commit holds them: the file system takes two paths of the ' +
        'commit for one, such as "IMPL.js" and "impl.js", ',
    },
  ])("throws where it does, naming both, and leaves each with its own contents where it does not: $how", (row) => {
    const { repo, root, alone } = withWorktree(FILES);
    commitFromIndex(repo, root, row.entries);
    if (takesForOne(repo, ...row.names)) {
      expect(() => alone()).toThrow(row.says);
    } else {
      expect(alone()).toBeNull();
      for (const [path, content] of row.entries) expect(readFileSync(join(root, path), "utf8")).toBe(content);
    }
  });

  test("takes two paths with the same contents wherever it runs", () => {
    const { repo, root, alone } = withWorktree(FILES);
    commitFromIndex(repo, root, [
      ["Impl.js", "same\n"],
      ["impl.js", "same\n"],
    ]);
    expect(alone()).toBeNull();
    for (const path of ["Impl.js", "impl.js"]) expect(readFileSync(join(root, path), "utf8")).toBe("same\n");
  });

  test("names both by their path from the root in a submodule the run moved", () => {
    const lib = createFixtureRepo({ "lib.js": "1\n" });
    onTestFinished(lib.cleanup);
    const { repo, root, alone, git } = withWorktree(FILES);
    repo.git("-C", root, ...ALLOW, "submodule", "add", "--quiet", lib.dir, "lib");
    repo.git("-C", root, "commit", "--quiet", "--message", "lib at one");
    const before = git.head(root);
    commitFromIndex(repo, join(root, "lib"), [
      ["README", "first\n"],
      ["readme", "last\n"],
    ]);
    repo.git("-C", root, "add", "lib");
    repo.git("-C", root, "commit", "--quiet", "--message", "lib with a pair");
    if (takesForOne(repo, "README", "readme")) {
      expect(() => alone({ before })).toThrow(
        'git wrote "lib/README" otherwise than the commit holds it: the file system takes "lib/README" and ' +
          '"lib/readme" for one path, ',
      );
    } else {
      expect(alone({ before })).toBeNull();
      expect(readFileSync(join(root, "lib/README"), "utf8")).toBe("first\n");
    }
  });

  test("throws on a file and a directory in a submodule the run moved, one of which is not there", () => {
    const lib = createFixtureRepo({ "lib.js": "1\n" });
    onTestFinished(lib.cleanup);
    const { repo, root, alone, git } = withWorktree(FILES);
    repo.git("-C", root, ...ALLOW, "submodule", "add", "--quiet", lib.dir, "lib");
    repo.git("-C", root, "commit", "--quiet", "--message", "lib at one");
    const before = git.head(root);
    commitFromIndex(repo, join(root, "lib"), [
      ["Build/x.js", "first\n"],
      ["build", "last\n"],
    ]);
    repo.git("-C", root, "add", "lib");
    repo.git("-C", root, "commit", "--quiet", "--message", "lib with a pair");
    if (takesForOne(repo, "Build", "build")) {
      expect(() => alone({ before })).toThrow(
        'git wrote "lib/Build/x.js" otherwise than the commit holds it: the file system takes "lib/Build" and ' +
          '"lib/build" for one path, ',
      );
    } else expect(alone({ before })).toBeNull();
  });

  /**
   * `checkOutAlone` with a git that makes one file of src/one.js and src/two.js, which holds the second, once its
   * checkout wrote them: what a file system that takes two paths for one leaves, on every file system.
   */
  function aloneOnOneFile({ repo, root, common }: Worktree): () => string | null {
    const bin = join(dirname(repo.dir), "bin");
    mkdirSync(bin);
    const real = execFileSync("sh", ["-c", "command -v git"], { env: repo.env, encoding: "utf8" }).trim();
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\ncase " $* " in *" reset --hard "*) "${real}" "$@" || exit $?; ` +
        `ln -f '${root}/src/two.js' '${root}/src/one.js'; exit 0 ;; esac\nexec "${real}" "$@"\n`,
    );
    chmodSync(join(bin, "git"), 0o755);
    const git = createGit({ ...repo.env, PATH: `${bin}:${repo.env.PATH}` });
    const request = { keep: [], before: "HEAD", setAside: false, conversions: NO_CONVERSIONS };
    return () => git.checkOutAlone(common, root, request);
  }
  const PAIR = [
    ["src/one.js", "first\n"],
    ["src/two.js", "last\n"],
  ] as const;
  const ONE_FILE =
    'git wrote "src/one.js" otherwise than the commit holds it: the file system takes "src/one.js" and "src/two.js" for ' +
    "one path, and holds only one of the two. Rename one, or run on a file system that tells them apart, as Linux's do";

  test.each<[string, Record<string, string>]>([
    ["no attribute", {}],
    ["text eol=crlf in the commit's own .gitattributes", { ".gitattributes": "*.js text eol=crlf\n" }],
  ])("throws, naming both, on one file under two paths: %s", (_, files) => {
    const worktree = withWorktree({ ...FILES, ...files });
    commitFromIndex(worktree.repo, worktree.root, PAIR);
    expect(aloneOnOneFile(worktree)).toThrow(new Error(ONE_FILE));
  });

  test("names a file that an attribute of the git directory converts apart from the two", () => {
    const worktree = withWorktree({ ...FILES, "id.txt": "$Id$\n" });
    commitFromIndex(worktree.repo, worktree.root, PAIR);
    mkdirSync(join(worktree.common, "info"), { recursive: true });
    writeFileSync(join(worktree.common, "info", "attributes"), "id.txt ident\n");
    const alone = aloneOnOneFile(worktree);
    expect(alone).toThrow(
      /^git wrote "id\.txt" otherwise than the commit holds it: a filter, an attribute or a setting /,
    );
    expect(alone).toThrow(`goes in a .gitattributes the commit holds; ${ONE_FILE}`);
  });
});
