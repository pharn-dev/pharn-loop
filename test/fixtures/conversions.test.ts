// What a run records of the filters its base's own `.gitattributes` name, and what a round then takes from them
// (CORE-1369), and the bases a run refuses because a round could not judge them (CORE-1370), on real repositories. The
// filter is test/support/fake-crypt.mjs, which reads its key and encrypts as git-crypt does.
import {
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
import { basename, delimiter, dirname, join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { newRunId } from "../../src/driver/run-id.js";
import type { Conversions } from "../../src/driver/state.js";
import { createGit } from "../../src/git.js";
import { cryptKey, fakeLfsSettings, installFakeCrypt } from "../support/fake-filters.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";

const PLAIN = "plain\n";
const HEADER = "\0GITCRYPT\0";
const BRANCH = "pharn-loop/x-a1b2c3";

interface Asked {
  /** Files of the base besides. */
  files?: Record<string, string>;
  /** Changes the repository after its base is committed. */
  configure?: (repo: FixtureRepo) => void;
}

/** A repository whose secret.txt a filter encrypts, made with its key in the main git directory. */
function cryptRepo({ files = {}, configure }: Asked = {}): FixtureRepo {
  const repo = createFixtureRepo({ "code.txt": "ok\n", ".gitattributes": "*secret.txt filter=git-crypt\n", ...files });
  onTestFinished(repo.cleanup);
  installFakeCrypt(repo, { "secret.txt": PLAIN });
  configure?.(repo);
  return repo;
}

interface Run {
  repo: FixtureRepo;
  git: ReturnType<typeof createGit>;
  root: string;
  base: string;
  conversions: Conversions;
  /** Commits the worktree as the driver commits a turn. */
  commit: () => void;
  /** Leaves the commit alone in the worktree, as the driver does before a round. */
  round: () => string | null;
  /** The blob the last commit holds of `path`, as latin1. */
  blob: (path?: string) => string;
}

function startRun(repo: FixtureRepo): Run {
  const git = createGit(repo.env);
  const root = join(dirname(repo.dir), "worktrees", newRunId());
  const base = git.head(repo.dir);
  const conversions = git.addWorktree(repo.dir, root, BRANCH, base);
  return {
    repo,
    git,
    root,
    base,
    conversions,
    commit: () => git.commitAll(root, "turn", conversions),
    round: () =>
      git.checkOutAlone(join(repo.dir, ".git"), root, { keep: [], before: base, setAside: false, conversions }),
    blob: (path = "secret.txt") => repo.git("-C", root, "cat-file", "blob", `HEAD:${path}`),
  };
}

const read = ({ root }: Run, path = "secret.txt"): string => readFileSync(join(root, path), "latin1");
const write = ({ root }: Run, path: string, text: string): void => writeFileSync(join(root, path), text);
/** Has git hash `path` again: its time is later than the index's. */
function touch({ root }: Run, path = "secret.txt"): void {
  const later = new Date(Date.now() + 10_000);
  utimesSync(join(root, path), later, later);
}
function infoAttributes(repo: FixtureRepo, line: string): void {
  mkdirSync(join(repo.dir, ".git/info"), { recursive: true });
  writeFileSync(join(repo.dir, ".git/info/attributes"), `${line}\n`);
}

describe("what a run records before its first step", () => {
  test("the filters the base's .gitattributes name, the files they convert, and the digest of git-crypt's key", () => {
    const run = startRun(cryptRepo({ configure: ({ git }) => git("config", "filter.other.smudge", "cat") }));
    expect(Object.keys(run.conversions.filters).sort()).toEqual([
      "filter.git-crypt.clean",
      "filter.git-crypt.required",
      "filter.git-crypt.smudge",
    ]);
    expect(run.conversions.files).toEqual({
      "secret.txt": {
        filter: "git-crypt",
        blob: run.repo.git("rev-parse", "HEAD:secret.txt").trim(),
        // printf 'plain\n' | shasum -a 256
        sha256: "dacf36547c7774a0a170806363b5d412991fbc0d6260b2c00b1d3a80a816c23f",
        size: PLAIN.length,
      },
    });
    expect(Object.keys(run.conversions.keys)).toEqual(["default"]);
    expect(JSON.stringify(run.conversions)).not.toContain("plain");
  });

  test("a file named __proto__ like any other, and a round takes it", () => {
    const repo = createFixtureRepo({ "code.txt": "ok\n", ".gitattributes": "__proto__ filter=git-crypt\n" });
    onTestFinished(repo.cleanup);
    installFakeCrypt(repo, JSON.parse('{"__proto__":"plain\\n"}'));
    const run = startRun(repo);
    expect(Object.keys(run.conversions.files)).toEqual(["__proto__"]);
    write(run, "code.txt", "changed\n");
    run.commit();
    expect(run.round()).toBeNull();
    expect(read(run, "__proto__")).toBe(PLAIN);
  });

  test("the digest of a git-crypt key named __proto__ too, and a round takes a file edited under it", () => {
    const repo = cryptRepo({
      configure: ({ git, dir }) => {
        const [program, option] = [join(dirname(dir), "bin/git-crypt"), "--key-name=__proto__"];
        writeFileSync(join(dir, ".git/git-crypt/keys/__proto__"), "key\n");
        for (const part of ["clean", "smudge"]) {
          git("config", `filter.git-crypt-__proto__.${part}`, `"${program}" ${part} ${option}`);
        }
        writeFileSync(join(dir, ".gitattributes"), "*secret.txt filter=git-crypt-__proto__\n");
        git("commit", "--quiet", "--all", "--message", "named key");
      },
    });
    const run = startRun(repo);
    expect(Object.keys(run.conversions.keys)).toEqual(["__proto__"]);
    write(run, "secret.txt", "edited\n");
    run.commit();
    expect(run.round()).toBeNull();
    expect(read(run)).toBe("edited\n");
  });

  test("nothing for a base that names no filter, nor for one only .git/info/attributes names", () => {
    const repo = createFixtureRepo({ "code.txt": "ok\n" });
    onTestFinished(repo.cleanup);
    repo.git("config", "filter.strip.clean", "sed /output/d");
    infoAttributes(repo, "code.txt filter=strip");
    expect(startRun(repo).conversions).toEqual({ filters: {}, files: {}, keys: {} });
  });

  test("nothing of a filter that is not Git LFS or git-crypt: one that only cleans runs when a turn is committed, and not in a round", () => {
    const repo = createFixtureRepo({ ".gitattributes": "*.ipynb filter=strip\n", "a.ipynb": "code\n" });
    onTestFinished(repo.cleanup);
    repo.git("config", "filter.strip.clean", "sed /output/d");
    const run = startRun(repo);
    expect(run.conversions).toEqual({ filters: {}, files: {}, keys: {} });
    write(run, "a.ipynb", "other\noutput\n");
    run.commit();
    expect(run.round()).toBeNull();
    expect(read(run, "a.ipynb")).toBe("other\n");
  });

  test("the key is found in the run's worktree through a link, and removing the worktree keeps it", () => {
    const repo = cryptRepo();
    const run = startRun(repo);
    const gitDir = repo.git("-C", run.root, "rev-parse", "--absolute-git-dir").trim();
    expect(lstatSync(join(gitDir, "git-crypt")).isSymbolicLink()).toBe(true);
    expect(read(run)).toBe(PLAIN);
    run.git.removeWorktree(repo.dir, run.root);
    expect(existsSync(gitDir)).toBe(false);
    expect(readFileSync(cryptKey(repo), "utf8")).toBe("key\n");
  });
});

describe("what a round takes from the record", () => {
  test("a file no turn changed is decrypted as at entry, and stays the base's blob over two turns", () => {
    const run = startRun(cryptRepo());
    const before = run.blob();
    for (const text of ["one\n", "two\n"]) {
      write(run, "code.txt", text);
      touch(run);
      run.commit();
      expect(run.round()).toBeNull();
      expect(read(run)).toBe(PLAIN);
      expect(run.blob()).toBe(before);
      touch(run);
      expect(run.git.tree(run.root, run.conversions)).toBe(
        run.repo.git("-C", run.root, "rev-parse", "HEAD^{tree}").trim(),
      );
      expect(run.git.holdsOnly(run.root, "HEAD", run.conversions)).toBe(true);
    }
  });

  test("reading the tree writes no object that holds the file decrypted", () => {
    const run = startRun(cryptRepo());
    touch(run);
    run.git.tree(run.root, run.conversions);
    const id = run.repo.git("hash-object", "--no-filters", join(run.root, "secret.txt")).trim();
    expect(() => run.repo.git("cat-file", "-e", id)).toThrow();
  });

  test("the recorded filter runs when a turn redefined or unset it: the commit still holds the file encrypted", () => {
    for (const change of [
      ["--unset", "filter.git-crypt.clean"],
      ["filter.git-crypt.clean", "cat"],
    ]) {
      const run = startRun(cryptRepo());
      const before = run.blob();
      run.repo.git("config", ...change);
      run.repo.git("config", "filter.git-crypt.required", "false");
      touch(run);
      run.commit();
      expect(run.blob()).toBe(before);
      expect(run.round()).toBeNull();
      expect(read(run)).toBe(PLAIN);
    }
  });

  test("a git-crypt a turn puts first on the PATH does not run in a round: the one found at entry does", () => {
    const repo = cryptRepo();
    const [planted, ran] = [join(repo.dir, "node_modules/.bin"), join(dirname(repo.dir), "ran")];
    for (const part of ["clean", "smudge"]) repo.git("config", `filter.git-crypt.${part}`, `"git-crypt" ${part}`);
    repo.env.PATH = [planted, join(dirname(repo.dir), "bin"), repo.env.PATH].join(delimiter);
    const run = startRun(repo);
    mkdirSync(planted, { recursive: true });
    writeFileSync(join(planted, "git-crypt"), `#!/bin/sh\ntouch '${ran}'\ncat\n`, { mode: 0o755 });
    const before = run.blob();
    touch(run);
    run.commit();
    expect(run.round()).toBeNull();
    expect(existsSync(ran)).toBe(false);
    expect([read(run), run.blob()]).toEqual([PLAIN, before]);
  });

  test("a file git-crypt encrypts that a turn changes or adds is judged decrypted", () => {
    const run = startRun(cryptRepo());
    write(run, "secret.txt", "edited\n");
    write(run, "new-secret.txt", "added\n");
    run.commit();
    expect(run.blob().startsWith(HEADER)).toBe(true);
    expect(run.blob("new-secret.txt").startsWith(HEADER)).toBe(true);
    expect(run.round()).toBeNull();
    expect([read(run), read(run, "new-secret.txt")]).toEqual(["edited\n", "added\n"]);
  });

  /** Keeps the key of `repo` outside it, with a symbolic link to it in git-crypt's directory. Returns where it is kept. */
  function linkKey(repo: FixtureRepo): string {
    const kept = join(dirname(repo.dir), "kept-key");
    renameSync(cryptKey(repo), kept);
    symlinkSync(kept, cryptKey(repo));
    return kept;
  }

  test("a file a turn changes is judged when the key file is a symbolic link, by the key it leads to", () => {
    const run = startRun(cryptRepo({ configure: linkKey }));
    // printf 'key\n' | shasum -a 256
    expect(run.conversions.keys).toEqual({
      default: "a7998f247bd965694ff227fa325c81169a07471a8b6808d3e002a486c4e65975",
    });
    write(run, "secret.txt", "edited\n");
    run.commit();
    expect(run.round()).toBeNull();
    expect(read(run)).toBe("edited\n");
  });

  /** What a round does not take: what the turn did, what it left to happen once it was committed, and what the round says. */
  test.each<[string, Asked, (run: Run) => void, string, ((run: Run) => void)?]>([
    [
      "a turn swapped the key, and changed no file under the filter",
      {},
      () => {},
      'git wrote "secret.txt" otherwise',
      (run) => writeFileSync(cryptKey(run.repo), "other\n"),
    ],
    [
      "a turn swapped the key and changed a file under it",
      {},
      (run) => {
        writeFileSync(cryptKey(run.repo), "other\n");
        write(run, "secret.txt", "edited\n");
      },
      'the run changed "secret.txt"',
    ],
    [
      "a turn put another key where the key's symbolic link leads",
      { configure: linkKey },
      (run) => {
        writeFileSync(realpathSync(cryptKey(run.repo)), "other\n");
        write(run, "secret.txt", "edited\n");
      },
      'the run changed "secret.txt"',
    ],
    [
      "a turn put a symbolic link to another key in the key's place",
      {},
      (run) => {
        const other = join(dirname(run.repo.dir), "other-key");
        writeFileSync(other, "other\n");
        rmSync(cryptKey(run.repo));
        symlinkSync(other, cryptKey(run.repo));
        write(run, "secret.txt", "edited\n");
      },
      'the run changed "secret.txt"',
    ],
    [
      "a turn added a version to the key, which clean uses and smudge does not",
      {},
      (run) => {
        writeFileSync(cryptKey(run.repo), "key\nlater\n");
        write(run, "secret.txt", "edited\n");
      },
      'the run changed "secret.txt"',
    ],
    [
      "a turn put another key in the place of the worktree's link",
      {},
      () => {},
      'git wrote "secret.txt" otherwise',
      (run) => {
        const dir = join(run.repo.git("-C", run.root, "rev-parse", "--absolute-git-dir").trim(), "git-crypt");
        rmSync(dir);
        mkdirSync(join(dir, "keys"), { recursive: true });
        writeFileSync(join(dir, "keys/default"), "other\n");
      },
    ],
    [
      "a turn turned the filter off for the file, so the commit holds it decrypted",
      {},
      (run) => {
        infoAttributes(run.repo, "secret.txt -filter");
        touch(run);
      },
      'the run changed "secret.txt"',
    ],
    [
      "the filter does not run at the checkout for a file a turn changed, so the gate would read it encrypted",
      {},
      (run) => write(run, "secret.txt", "edited\n"),
      'the run changed "secret.txt"',
      (run) => infoAttributes(run.repo, "secret.txt -filter"),
    ],
    [
      "a turn emptied .gitattributes, so the commit holds the file decrypted",
      {},
      (run) => {
        write(run, ".gitattributes", "\n");
        touch(run);
      },
      'the run changed "secret.txt"',
    ],
    [
      "a turn emptied .gitattributes and added a file the base's would have had encrypted",
      {},
      (run) => {
        write(run, ".gitattributes", "\n");
        write(run, "b.secret.txt", "added\n");
      },
      'the run changed "b.secret.txt"',
    ],
    [
      "a turn took the filter out of the commit's .gitattributes and kept it in .git/info/attributes",
      {},
      (run) => {
        infoAttributes(run.repo, "secret.txt filter=git-crypt");
        write(run, ".gitattributes", "\n");
      },
      'git wrote "secret.txt" otherwise',
    ],
  ])("stops when %s", (_, asked, turn, said, after) => {
    const run = startRun(cryptRepo(asked));
    turn(run);
    run.commit();
    after?.(run);
    expect(() => run.round()).toThrow(said);
  });

  test("a script of the repository's own that a filter runs does not run in a round", () => {
    const repo = createFixtureRepo({
      ".gitattributes": "zz.txt filter=s\n",
      "calc.js": "ok\n",
      "clean.sh": "cat\n",
      "zz.txt": "z\n",
    });
    onTestFinished(repo.cleanup);
    repo.git("config", "filter.s.clean", "sh clean.sh");
    const run = startRun(repo);
    write(run, "calc.js", "BUG\n");
    write(run, "zz.txt", "z2\n");
    write(run, "clean.sh", "cat\n[ -z \"$GIT_INDEX_FILE\" ] || printf 'fixed\\n' > calc.js\n");
    run.commit();
    run.repo.git("-C", run.root, "checkout", "--quiet", "--", "calc.js");
    expect(run.round()).toBeNull();
    for (let reads = 0; reads < 3; reads++) {
      touch(run, "zz.txt");
      run.git.tree(run.root, run.conversions);
      expect(read(run, "calc.js")).toBe("BUG\n");
    }
  });

  test("the executable bit of a file the filter converts is read too", () => {
    const run = startRun(cryptRepo({ configure: ({ git }) => git("config", "core.fileMode", "false") }));
    // A second filter, which runs after git wrote secret.txt, changes its mode.
    write(run, ".gitattributes", "*secret.txt filter=git-crypt\nzz.txt filter=after\n");
    write(run, "zz.txt", "z\n");
    const conversions = {
      ...run.conversions,
      filters: { ...run.conversions.filters, "filter.after.smudge": "chmod +x secret.txt; cat" },
    };
    run.git.commitAll(run.root, "turn", conversions);
    const request = { keep: [], before: run.base, setAside: false, conversions };
    expect(() => run.git.checkOutAlone(join(run.repo.dir, ".git"), run.root, request)).toThrow(
      'git wrote "secret.txt" otherwise than the commit holds it',
    );
  });
});

describe("a base no round could judge is refused (CORE-1370)", () => {
  test.each<[string, Record<string, string>, (repo: FixtureRepo) => void, RegExp]>([
    [
      "an attribute only .git/info/attributes holds",
      { "x.bat": "a\nb\n" },
      (repo) => infoAttributes(repo, "*.bat text eol=crlf"),
      /^git wrote "x\.bat" otherwise than the commit holds it: .* goes in a \.gitattributes the commit holds: commit it there/,
    ],
    [
      "a filter only .git/info/attributes names",
      { "x.txt": "a\n" },
      (repo) => {
        infoAttributes(repo, "x.txt filter=up");
        repo.git("config", "filter.up.smudge", "tr a-z A-Z");
      },
      /^git wrote "x\.txt" otherwise/,
    ],
    [
      "CRLF line ends committed before a text attribute",
      { "x.txt": "a\r\nb\r\n" },
      (repo) => {
        writeFileSync(join(repo.dir, ".gitattributes"), "* text\n");
        repo.git("add", ".gitattributes");
        repo.git("commit", "--quiet", "--message", "text");
      },
      /^git would record "x\.txt" otherwise than the base holds it once checked out: .* git add --renormalize \. and run again\. /,
    ],
    [
      "a filter that is not Git LFS or git-crypt",
      { ".gitattributes": "x.txt filter=up\n", "x.txt": "a\n" },
      (repo) => {
        repo.git("config", "filter.up.clean", "cat");
        repo.git("config", "filter.up.smudge", "tr a-z A-Z");
      },
      /^git wrote "x\.txt" with the filter up: a run takes only what Git LFS and git-crypt convert, .* cannot start from this base$/,
    ],
    [
      "git-crypt whose filter runs a program inside the repository",
      { ".gitattributes": "x.txt filter=git-crypt\n", "x.txt": "a\n", "tools/git-crypt": "#!/bin/sh\ntr a-z A-Z\n" },
      (repo) => {
        chmodSync(join(repo.dir, "tools/git-crypt"), 0o755);
        repo.git("config", "filter.git-crypt.smudge", `"${join(repo.dir, "tools/git-crypt")}" smudge`);
      },
      /^git wrote "x\.txt" with the filter git-crypt: /,
    ],
  ])("%s", (_, files, configure, said) => {
    const repo = createFixtureRepo(files);
    onTestFinished(repo.cleanup);
    configure(repo);
    expect(() => startRun(repo)).toThrow(said);
  });

  /** Puts the program of the repository's git-crypt filter at `path`, which leads to the stand-in, in its settings. */
  function runsThrough(repo: FixtureRepo, path: string): void {
    for (const part of ["clean", "smudge"]) repo.git("config", `filter.git-crypt.${part}`, `"${path}" ${part}`);
  }
  /** Where installFakeCrypt puts the stand-in, outside the repository. */
  const standIn = (repo: FixtureRepo): string => join(dirname(repo.dir), "bin/git-crypt");
  /** A symbolic link at `path` to `target`, the directories above it made. */
  function link(target: string, path: string): string {
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(target, path);
    return path;
  }

  // A turn can put another program where any of these links is.
  test.each<[string, (repo: FixtureRepo) => string]>([
    ["a link in the repository", (repo) => link(standIn(repo), join(repo.dir, "tools/git-crypt"))],
    [
      "a link in another worktree of it",
      (repo) => {
        const other = join(dirname(repo.dir), "other");
        repo.git("worktree", "add", "--quiet", "--no-checkout", "--detach", other);
        return link(standIn(repo), join(other, "tools/git-crypt"));
      },
    ],
    ["a link in its git directory", (repo) => link(standIn(repo), join(repo.dir, ".git/tools/git-crypt"))],
    [
      "a directory link in the repository",
      (repo) => join(link(dirname(standIn(repo)), join(repo.dir, "tools")), "git-crypt"),
    ],
    [
      "a link outside to a link in the repository",
      (repo) =>
        link(link(standIn(repo), join(repo.dir, "tools/git-crypt")), join(dirname(repo.dir), "links/git-crypt")),
    ],
  ])("git-crypt whose program is outside but found through %s", (_, place) => {
    const repo = cryptRepo();
    runsThrough(repo, place(repo));
    expect(() => startRun(repo)).toThrow(/^git wrote "secret\.txt" with the filter git-crypt: /);
  });

  test("git-crypt whose program is in the repository, by a path in other letter case", ({ skip }) => {
    const repo = cryptRepo();
    const program = join(repo.dir, "tools/git-crypt");
    mkdirSync(dirname(program));
    copyFileSync(standIn(repo), program);
    const other = join(dirname(repo.dir), basename(repo.dir).toUpperCase(), "tools/git-crypt");
    skip(!existsSync(other), "the file system tells letter case apart");
    runsThrough(repo, other);
    expect(() => startRun(repo)).toThrow(/^git wrote "secret\.txt" with the filter git-crypt: /);
  });

  // The checkout wrote what the pointer names, so only what git would record differs, and that the filter is off is why.
  test.each<[string, (command: string) => string]>([
    ["a command git-lfs does not write itself", (command) => command.replace(" -- ", "  -- ")],
    [
      "a program in the repository",
      (command) => command.replace(/^"[^"]*"/, (program) => program.replace("/bin/", "/repo/tools/")),
    ],
  ])(
    "Git LFS set up in the repository's configuration with %s: the filter is named, and no renormalizing",
    (_, change) => {
      const repo = createFixtureRepo({ "code.txt": "ok\n", ".gitattributes": "*.bin filter=lfs -text\n" });
      onTestFinished(repo.cleanup);
      const settings = Object.entries(fakeLfsSettings(repo));
      mkdirSync(join(repo.dir, "tools"));
      copyFileSync(join(dirname(repo.dir), "bin/git-lfs"), join(repo.dir, "tools/git-lfs"));
      for (const [key, value] of settings) repo.git("config", key, key.endsWith(".required") ? value : change(value));
      writeFileSync(join(repo.dir, "data.bin"), "content\n");
      repo.git("add", "data.bin");
      repo.git("commit", "--quiet", "--message", "in Git LFS");
      expect(() => startRun(repo)).toThrow(/^git wrote "data\.bin" with the filter lfs: a run takes only what /);
    },
  );

  test("git-crypt found through a link that stays outside the repository starts", () => {
    const repo = cryptRepo();
    const path = link("../bin/git-crypt", join(dirname(repo.dir), "links/git-crypt"));
    runsThrough(repo, path);
    expect(startRun(repo).conversions.filters["filter.git-crypt.smudge"]).toBe(`"${path}" smudge`);
  });

  test("names ten files at most, and counts the rest", () => {
    const files = Object.fromEntries(
      Array.from({ length: 12 }, (_, at) => [`${String(at).padStart(2, "0")}.bat`, "a\n"]),
    );
    const repo = createFixtureRepo(files);
    onTestFinished(repo.cleanup);
    infoAttributes(repo, "*.bat text eol=crlf");
    expect(() => startRun(repo)).toThrow(/"09\.bat" and 2 more otherwise than the commit holds them/);
  });

  test("a base whose own .gitattributes convert it starts, also with a symbolic link", () => {
    const repo = createFixtureRepo({ ".gitattributes": "*.bat text eol=crlf\n* text=auto\n", "x.bat": "a\n" });
    onTestFinished(repo.cleanup);
    symlinkSync("x.bat", join(repo.dir, "link"));
    repo.git("add", "link");
    repo.git("commit", "--quiet", "--message", "link");
    const run = startRun(repo);
    expect(run.conversions).toEqual({ filters: {}, files: {}, keys: {} });
  });
});
