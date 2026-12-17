// The `fileStats` and `writtenFiles` ports against real repositories and the real filesystem: the files a gate command
// wrote, even when it put their bytes back before it exited, but the reports the run names and the files git ignores
// (CORE-1265). Each test takes the stats, acts as a gate command would, and asks which files it wrote. The tree id,
// which E17 compares, does not change for any write that puts the bytes back: only the stat shows it.
import { execFileSync } from "node:child_process";
import {
  type BigIntStats,
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { fileStats, writtenFiles } from "../../src/gate/writes.js";
import { createGit, pathBytes } from "../../src/git.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";

const A = "export const a = 1;\n";
const FILES = {
  ".gitignore": "dist/\n",
  "a.js": A,
  "b.js": "export const b = 1;\n",
  "cov/lcov.info": "TN:\n",
  "junit.xml": "<testsuites/>\n",
};

/**
 * Longer than one tick of the coarsest clock a filesystem stamps a change with (Linux before 6.13: 1 to 10 ms), so a
 * write after it never gets the time of the file's last change. The driver's own commit and reads before a gate
 * command take longer than this.
 */
const TICK_MS = 50;

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** A fixture repository with FILES and checked-out submodules at `paths`, each holding `lib.js`. */
function newRepo(...paths: string[]): FixtureRepo {
  const repo = createFixtureRepo(FILES);
  onTestFinished(repo.cleanup);
  for (const path of paths) {
    const sub = createFixtureRepo({ "lib.js": "export const x = 1;\n" });
    onTestFinished(sub.cleanup);
    repo.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", sub.dir, path);
  }
  if (paths.length > 0) repo.git("commit", "--quiet", "--message", "add the submodules");
  return repo;
}

const write = (repo: FixtureRepo, path: string, text: string | Buffer): void => {
  mkdirSync(join(repo.dir, path, ".."), { recursive: true });
  writeFileSync(join(repo.dir, path), text);
};

/** Runs `command` with `sh -c` in `repo`, as a gate command runs. */
const sh = (repo: FixtureRepo, command: string): void => {
  execFileSync("sh", ["-c", command], { cwd: repo.dir, env: repo.env, stdio: "ignore" });
};

interface Ran {
  /** What `writtenFiles` named. */
  written: readonly string[];
  /** True when the tree id E17 compares is the same before and after the command. */
  sameTree: boolean;
}

/**
 * Takes the stats of `repo` but `except`, runs `command` as a gate command does once one clock tick has passed, and
 * returns what the port names, but `named`.
 */
function gateCommand(
  repo: FixtureRepo,
  command: () => void,
  options: { except?: readonly string[]; named?: readonly string[] } = {},
): Ran {
  const git = createGit(repo.env);
  const tree = git.tree(repo.dir);
  const before = fileStats(git, { root: repo.dir, except: options.except ?? [] });
  sleep(TICK_MS);
  command();
  const written = writtenFiles({ root: repo.dir, before, named: options.named ?? [] });
  return { written, sameTree: git.tree(repo.dir) === tree };
}

describe("writtenFiles names nothing for a command that only reads", () => {
  test.each([
    ["cat", "cat a.js b.js > /dev/null"],
    ["git status", "git status --porcelain > /dev/null"],
    ["git diff --quiet", "git diff --quiet HEAD"],
    ["git update-index --refresh, which rewrites the index, not the files", "git update-index -q --refresh"],
    ["node --check", `${JSON.stringify(process.execPath)} --check a.js`],
  ])("%s", (_name, command) => {
    const repo = newRepo();
    expect(gateCommand(repo, () => sh(repo, command))).toEqual({ written: [], sameTree: true });
  });
});

describe("writtenFiles names a tracked file the command wrote, whose bytes are as they were", () => {
  const path = (repo: FixtureRepo) => join(repo.dir, "a.js");
  test.each([
    ["written with the same bytes", (repo: FixtureRepo) => write(repo, "a.js", A)],
    [
      "rewritten and put back",
      (repo: FixtureRepo) => {
        write(repo, "a.js", "export const a = 2;\n");
        write(repo, "a.js", A);
      },
    ],
    [
      "renamed away, replaced, and renamed back",
      (repo: FixtureRepo) => {
        renameSync(path(repo), `${path(repo)}.bak`);
        write(repo, "a.js", "export const a = 2;\n");
        renameSync(`${path(repo)}.bak`, path(repo));
      },
    ],
    [
      "replaced by a copy through a rename",
      (repo: FixtureRepo) => {
        copyFileSync(path(repo), `${path(repo)}.tmp`);
        renameSync(`${path(repo)}.tmp`, path(repo));
      },
    ],
    [
      "made executable and back",
      (repo: FixtureRepo) => {
        chmodSync(path(repo), 0o755);
        chmodSync(path(repo), 0o644);
      },
    ],
    [
      "removed and written again",
      (repo: FixtureRepo) => {
        rmSync(path(repo));
        write(repo, "a.js", A);
      },
    ],
  ])("%s", (_name, command) => {
    const repo = newRepo();
    expect(gateCommand(repo, () => command(repo))).toEqual({ written: ["a.js"], sameTree: true });
  });

  test("rewritten and put back with its modification time, to the nanosecond: only the change time differs", () => {
    const repo = newRepo();
    const file = join(repo.dir, "a.js");
    const saved = join(repo.dir, "..", "a.js.times");
    let before: BigIntStats | undefined;
    const ran = gateCommand(repo, () => {
      before = lstatSync(file, { bigint: true });
      sh(repo, `cp -p a.js ${JSON.stringify(saved)}`);
      write(repo, "a.js", "export const a = 2;\n");
      write(repo, "a.js", A);
      sh(repo, `touch -r ${JSON.stringify(saved)} a.js`);
    });
    const after = lstatSync(file, { bigint: true });
    // The command put the modification time back, so only the change time can show the write.
    expect(after.mtimeNs).toBe(before?.mtimeNs);
    expect(after.ctimeNs).not.toBe(before?.ctimeNs);
    expect(ran).toEqual({ written: ["a.js"], sameTree: true });
  });

  test("written in the second of its last change, which a comparison of whole seconds misses", () => {
    const repo = newRepo();
    const git = createGit(repo.env);
    // Each attempt starts at the beginning of a second, so the whole case fits in it; a busy machine may need another.
    let inOneSecond = false;
    let written: readonly string[] = [];
    for (let attempt = 0; attempt < 5 && !inOneSecond; attempt += 1) {
      sleep(1000 - (Date.now() % 1000));
      const started = Math.floor(Date.now() / 1000);
      write(repo, "a.js", A);
      const before = fileStats(git, { root: repo.dir, except: [] });
      sleep(TICK_MS);
      write(repo, "a.js", A);
      written = writtenFiles({ root: repo.dir, before, named: [] });
      inOneSecond = Math.floor(Date.now() / 1000) === started;
    }
    expect(inOneSecond).toBe(true);
    expect(written).toEqual(["a.js"]);
  });

  test("names each file the command wrote, by its path, in the order git names paths", () => {
    const repo = newRepo();
    write(repo, "src/z.js", "z\n");
    write(repo, "a-new.js", "n\n");
    const ran = gateCommand(repo, () => {
      for (const path of ["src/z.js", "b.js", "a-new.js", "a.js"]) {
        write(repo, path, readFileSync(join(repo.dir, path)));
      }
    });
    expect(ran.written).toEqual(["a-new.js", "a.js", "b.js", "src/z.js"]);
  });
});

describe("which files writtenFiles compares", () => {
  test("names a file git does not track and does not ignore, such as one the setup command left", () => {
    const repo = newRepo();
    write(repo, "generated.js", "export {};\n");
    expect(gateCommand(repo, () => write(repo, "generated.js", "export {};\n")).written).toEqual(["generated.js"]);
  });

  test("never names a file git ignores", () => {
    const repo = newRepo();
    write(repo, "dist/a.js", "built\n");
    expect(gateCommand(repo, () => write(repo, "dist/a.js", "built\n")).written).toEqual([]);
  });

  test("leaves out the reports it is given at exactly their paths, also when git tracks them", () => {
    const repo = newRepo();
    const reports = () => {
      write(repo, "cov/lcov.info", "TN:\n");
      write(repo, "junit.xml", "<testsuites/>\n");
    };
    expect(gateCommand(repo, reports, { except: ["cov/lcov.info", "junit.xml"] }).written).toEqual([]);
    expect(gateCommand(repo, reports, { except: ["./cov/lcov.info", "cov//../junit.xml"] }).written).toEqual([]);
    expect(gateCommand(repo, reports, { except: ["cov/lcov.info"] }).written).toEqual(["junit.xml"]);
  });

  test("leaves out a report reached through a symbolic link to a directory, and names any other file there", () => {
    const repo = newRepo();
    symlinkSync("cov", join(repo.dir, "out"));
    write(repo, "cov/other.info", "TN:\n");
    const ran = gateCommand(
      repo,
      () => {
        write(repo, "out/lcov.info", "TN:\n");
        write(repo, "out/other.info", "TN:\n");
      },
      { except: ["out/lcov.info"] },
    );
    expect(ran.written).toEqual(["cov/other.info"]);
  });

  test("names a file under a directory at a report's path: only the file at exactly that path is left out", () => {
    const repo = newRepo();
    rmSync(join(repo.dir, "junit.xml"));
    write(repo, "junit.xml/a.js", A);
    expect(gateCommand(repo, () => write(repo, "junit.xml/a.js", A), { except: ["junit.xml"] }).written).toEqual([
      "junit.xml/a.js",
    ]);
  });

  test("leaves out what E17 already named: a file changed, and every file of a submodule named by its path", () => {
    const repo = newRepo("vendor/lib");
    const ran = gateCommand(
      repo,
      () => {
        write(repo, "a.js", "export const a = 2;\n");
        write(repo, "b.js", readFileSync(join(repo.dir, "b.js")));
        write(repo, "vendor/lib/lib.js", "export const x = 1;\n");
      },
      { named: ["a.js", "vendor/lib/"] },
    );
    expect(ran.written).toEqual(["b.js"]);
  });

  test("names a file of a checked-out submodule by its path from the root, never the submodule's directory", () => {
    const repo = newRepo("vendor/lib");
    const ran = gateCommand(repo, () => write(repo, "vendor/lib/lib.js", "export const x = 1;\n"));
    expect(ran).toEqual({ written: ["vendor/lib/lib.js"], sameTree: true });
  });

  test("passes over a submodule that is not checked out", () => {
    const repo = newRepo("vendor/lib");
    repo.git("submodule", "deinit", "--quiet", "--all", "--force");
    expect(gateCommand(repo, () => sh(repo, "ls vendor/lib > /dev/null")).written).toEqual([]);
  });

  test.each([
    ["a space", "with space.js"],
    ["a line break", "line\nbreak.js"],
    ["the name __proto__", "__proto__"],
  ])("takes a path with %s as it is", (_name, path) => {
    const repo = newRepo();
    write(repo, path, "x\n");
    repo.git("add", "--all");
    repo.git("commit", "--quiet", "--message", "add it");
    expect(gateCommand(repo, () => write(repo, path, "x\n")).written).toEqual([path]);
    expect(gateCommand(repo, () => sh(repo, "cat a.js > /dev/null")).written).toEqual([]);
  });

  // Linux takes any byte but `/` and NUL in a name; APFS, on macOS, refuses a name that is not UTF-8.
  test.runIf(process.platform === "linux")("reads a name that is not UTF-8 by its bytes, once per file", () => {
    const repo = newRepo();
    // Both decode to "b\uFFFD.js" as UTF-8: read so, they would be one name that leads to no file. Each is named as
    // pathText gives it (CORE-1270).
    const named = (name: string): Buffer => Buffer.concat([Buffer.from(`${repo.dir}/`), Buffer.from(name, "latin1")]);
    const ff = named("b\xff.js");
    writeFileSync(named("b\xfe.js"), "x\n");
    writeFileSync(ff, "y\n");
    repo.git("add", "--all");
    repo.git("commit", "--quiet", "--message", "add them");
    expect(gateCommand(repo, () => writeFileSync(ff, readFileSync(ff)))).toEqual({
      written: ["b\udcff.js"],
      sameTree: true,
    });
    expect(gateCommand(repo, () => sh(repo, "cat a.js > /dev/null")).written).toEqual([]);
  });

  test("lists two tracked names that are not UTF-8 by their bytes, as two, on every filesystem", () => {
    const repo = newRepo();
    // Recorded in the index alone, since APFS refuses such a name: the files are gone from the work tree.
    const blob = repo.git("rev-parse", "HEAD:a.js").trim();
    const entry = (name: string): Buffer => Buffer.from(`100644 ${blob}\t${name}\0`, "latin1");
    execFileSync("git", ["update-index", "-z", "--index-info"], {
      cwd: repo.dir,
      env: repo.env,
      input: Buffer.concat([entry("b\xfe.js"), entry("b\xff.js")]),
    });
    const listed = createGit(repo.env)
      .files(repo.dir)
      .map((path) => pathBytes(path).toString("hex"));
    expect(listed).toContain(Buffer.from("b\xfe.js", "latin1").toString("hex"));
    expect(listed).toContain(Buffer.from("b\xff.js", "latin1").toString("hex"));
    expect(gateCommand(repo, () => sh(repo, "cat a.js > /dev/null")).written).toEqual([]);
  });

  test("a changed file whose name is not UTF-8 is left out by the name changedFiles gives it, and no other is", () => {
    const repo = newRepo();
    // No file is needed: both are gone now, so both stats differ from the ones taken before.
    const before = new Map([
      ["b\udcfe.js", "taken before"],
      ["b\udcff.js", "taken before"],
    ]);
    expect(writtenFiles({ root: repo.dir, before, named: ["b\udcff.js"] })).toEqual(["b\udcfe.js"]);
    expect(writtenFiles({ root: repo.dir, before, named: [] })).toEqual(["b\udcfe.js", "b\udcff.js"]);
  });

  test("names a file that the command removed", () => {
    const repo = newRepo();
    expect(gateCommand(repo, () => rmSync(join(repo.dir, "b.js"))).written).toEqual(["b.js"]);
  });

  test("throws when git cannot list the files: outside a work tree", () => {
    const repo = newRepo();
    const outside = join(repo.dir, "..", "outside");
    mkdirSync(outside);
    expect(() => fileStats(createGit(repo.env), { root: outside, except: [] })).toThrow();
  });
});

// tmpfs, where a Linux runner keeps /dev/shm: its own times, at the kernel clock's grain.
test.runIf(existsSync("/dev/shm"))("names a file written with the same bytes on tmpfs", () => {
  const tmp = process.env.TMPDIR;
  process.env.TMPDIR = "/dev/shm";
  let repo: FixtureRepo;
  try {
    repo = newRepo();
  } finally {
    if (tmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = tmp;
  }
  expect(repo.dir.startsWith(`${realpathSync("/dev/shm")}/`)).toBe(true);
  expect(gateCommand(repo, () => write(repo, "a.js", A))).toEqual({ written: ["a.js"], sameTree: true });
});
