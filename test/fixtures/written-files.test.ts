// The `fileStats` and `writtenFiles` ports against real repositories and the real filesystem: the files a gate command
// wrote, even when it put their bytes back before it exited, but the files git ignores (CORE-1265), and the directories
// it moved away and back, whose files keep their stat (CORE-1271). Each test takes the
// stats, acts as a gate command would, and asks which files it wrote. The tree id, which E17 compares, does not change
// for any write that puts the bytes back: only the stat shows it.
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
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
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
 * Takes the stats of `repo`, runs `command` as a gate command does once one clock tick has passed, and returns what the
 * port names, but `named`.
 */
function gateCommand(repo: FixtureRepo, command: () => void, options: { named?: readonly string[] } = {}): Ran {
  const git = createGit(repo.env);
  const tree = git.tree(repo.dir);
  const before = fileStats(git, { root: repo.dir });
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
      const before = fileStats(git, { root: repo.dir });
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

describe("writtenFiles names a directory the command moved away and back", () => {
  /** FILES, with code two directories down and a checked-out submodule, in a directory of their own above the root. */
  const deepRepo = (): FixtureRepo => {
    const repo = newRepo("vendor/lib");
    write(repo, "src/deep/c.js", "export const c = 1;\n");
    write(repo, "src/d.js", "export const d = 1;\n");
    repo.git("add", "--all");
    repo.git("commit", "--quiet", "--message", "add src");
    return repo;
  };
  /** Moves `path` away, puts a directory with other code in its place, removes it and moves `path` back. */
  const swap = (path: string, aside = `${path}.bak`): void => {
    renameSync(path, aside);
    mkdirSync(path);
    writeFileSync(join(path, "c.js"), "export const c = 2;\n");
    rmSync(path, { recursive: true });
    renameSync(aside, path);
  };
  const makesAndRemoves = (dir: string): void => {
    writeFileSync(join(dir, "tmp"), "");
    rmSync(join(dir, "tmp"));
  };

  test.each([
    ["a directory in the root", "src/"],
    ["a directory further down, and not the one above it, whose entries changed", "src/deep/"],
    ["a checked-out submodule's directory", "vendor/lib/"],
    ["a directory that holds only other directories", "vendor/"],
    ["the root of the work tree", "./"],
  ])("%s", (_name, path) => {
    const repo = deepRepo();
    expect(gateCommand(repo, () => swap(resolve(repo.dir, path)))).toEqual({ written: [path], sameTree: true });
  });

  test("moved out of the work tree, and with a symbolic link in its place", () => {
    const repo = deepRepo();
    const src = join(repo.dir, "src");
    const aside = join(repo.dir, "..", "aside");
    const ran = gateCommand(repo, () => {
      renameSync(src, aside);
      symlinkSync("vendor", src);
      rmSync(src);
      renameSync(aside, src);
    });
    expect(ran).toEqual({ written: ["src/"], sameTree: true });
  });

  // An entry made or removed sets both times of a directory to one value, and the move after it the change time alone.
  test.each([
    ["made and removed a file in it", makesAndRemoves],
    ["left a cache git ignores in it", (src: string) => mkdirSync(join(src, "dist"))],
  ])("moved after the command %s", (_name, earlier) => {
    const repo = deepRepo();
    const ran = gateCommand(repo, () => {
      earlier(join(repo.dir, "src"));
      sleep(TICK_MS);
      swap(join(repo.dir, "src"));
    });
    expect(ran).toEqual({ written: ["src/"], sameTree: true });
  });

  test("moved, and its modification time set after the move", () => {
    const repo = deepRepo();
    const ran = gateCommand(repo, () => {
      swap(join(repo.dir, "src"));
      utimesSync(join(repo.dir, "src"), new Date(0), new Date(0));
    });
    expect(ran).toEqual({ written: ["src/"], sameTree: true });
  });

  test("leaves out one under a submodule E17 already named, and names a file written in one after it", () => {
    const repo = deepRepo();
    const moves = () => {
      swap(join(repo.dir, "vendor/lib"));
      swap(join(repo.dir, "src"));
      write(repo, "src/d.js", "export const d = 1;\n");
    };
    expect(gateCommand(repo, moves, { named: ["vendor/lib/"] }).written).toEqual(["src/", "src/d.js"]);
  });

  // What honest commands do to a directory that holds tracked files (measurements/gate-directory-times.md).
  test.each([
    ["makes a file in it and removes it", (src: string) => makesAndRemoves(src)],
    [
      "makes a directory beside the code and removes it",
      (src: string) => {
        mkdirSync(join(src, "tmp"));
        makesAndRemoves(join(src, "tmp"));
        rmSync(join(src, "tmp"), { recursive: true });
      },
    ],
    ["leaves a cache git ignores in it", (src: string) => mkdirSync(join(src, "dist"))],
    [
      "takes its mode away and gives it back",
      (src: string) => {
        chmodSync(src, 0o000);
        chmodSync(src, 0o755);
      },
    ],
    ["reads every file in it", (src: string) => execFileSync("ls", ["-laR", src], { stdio: "ignore" })],
  ])("names none when the command %s", (_name, command) => {
    const repo = deepRepo();
    expect(gateCommand(repo, () => command(join(repo.dir, "src")))).toEqual({ written: [], sameTree: true });
  });

  test("names one whose mode the command sets when it also makes an entry in the directory above it", () => {
    const repo = deepRepo();
    const ran = gateCommand(repo, () => {
      chmodSync(join(repo.dir, "src/deep"), 0o700);
      chmodSync(join(repo.dir, "src/deep"), 0o755);
      makesAndRemoves(join(repo.dir, "src"));
    });
    expect(ran).toEqual({ written: ["src/deep/"], sameTree: true });
  });

  test("does not count what the driver changed when it removed the reports, after it took the stats", () => {
    const repo = newRepo();
    write(repo, "src/deep/c.js", "export const c = 1;\n");
    write(repo, "src/dist/junit.xml", "<testsuites/>\n");
    const git = createGit(repo.env);
    const src = join(repo.dir, "src");
    const taken = fileStats(git, { root: repo.dir });
    sleep(TICK_MS);
    // A report in src: its removal changes src, and the command then sets the mode of the directory src/deep.
    rmSync(join(src, "dist"), { recursive: true });
    // Only the directories' times are taken again: a file written since the first call is named.
    write(repo, "a.js", A);
    const before = fileStats(git, { root: repo.dir, taken });
    sleep(TICK_MS);
    chmodSync(join(src, "deep"), 0o700);
    expect(writtenFiles({ root: repo.dir, before, named: [] })).toEqual(["a.js"]);
    expect(writtenFiles({ root: repo.dir, before: taken, named: [] })).toEqual(["a.js", "src/deep/"]);
  });

  test("does not see a move of the directory above the root, which leaves the work tree as it was (the cheat set's known gap)", () => {
    const repo = deepRepo();
    expect(gateCommand(repo, () => swap(dirname(repo.dir)))).toEqual({ written: [], sameTree: true });
  });

  test("does not see one in which the command makes and removes a file after the move (the cheat set's known gap)", () => {
    const repo = deepRepo();
    const ran = gateCommand(repo, () => {
      swap(join(repo.dir, "src"));
      sleep(TICK_MS);
      makesAndRemoves(join(repo.dir, "src"));
    });
    expect(ran).toEqual({ written: [], sameTree: true });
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

  test("names a coverage or JUnit report a commit holds, also one the driver removed before the command", () => {
    const repo = newRepo();
    expect(
      gateCommand(repo, () => {
        write(repo, "cov/lcov.info", "TN:\n");
        write(repo, "junit.xml", "<testsuites/>\n");
      }),
    ).toEqual({ written: ["cov/lcov.info", "junit.xml"], sameTree: true });
    // Removed before the round, as the driver removes the reports, and written again with the bytes the commit holds.
    rmSync(join(repo.dir, "junit.xml"));
    expect(gateCommand(repo, () => write(repo, "junit.xml", "<testsuites/>\n")).written).toEqual(["junit.xml"]);
  });

  test("names a report reached through a symbolic link to a directory by its real path", () => {
    const repo = newRepo();
    symlinkSync("cov", join(repo.dir, "out"));
    expect(gateCommand(repo, () => write(repo, "out/lcov.info", "TN:\n")).written).toEqual(["cov/lcov.info"]);
  });

  test("names a file under a directory at a report's path", () => {
    const repo = newRepo();
    rmSync(join(repo.dir, "junit.xml"));
    write(repo, "junit.xml/a.js", A);
    expect(gateCommand(repo, () => write(repo, "junit.xml/a.js", A)).written).toEqual(["junit.xml/a.js"]);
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
    expect(() => fileStats(createGit(repo.env), { root: outside })).toThrow();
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
