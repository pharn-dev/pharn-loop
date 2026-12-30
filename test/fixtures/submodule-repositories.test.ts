import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { createGit, setupCommandEnv } from "../../src/git.js";
import { configText, directoryIn, isRenewed, renewRepositories } from "../../src/submodule-repositories.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";

// The git directories of a run's submodules, made again before the setup command as git clones them (CORE-1375).

const ALLOW = ["-c", "protocol.file.allow=always"];

/** A clone of `source` under `<top>/modules/<name>`, as `git submodule update` makes one, its work tree at `<top>/<name>`. */
function cloned(source: FixtureRepo, name = "lib", ...args: string[]) {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "pharn-loop-modules-")));
  onTestFinished(() => rmSync(top, { recursive: true, force: true }));
  const dir = join(top, "modules", name);
  mkdirSync(dirname(dir), { recursive: true });
  source.git(
    ...ALLOW,
    "clone",
    "--quiet",
    ...args,
    "--separate-git-dir",
    dir,
    `file://${source.dir}`,
    join(top, "work"),
  );
  const git = (...rest: string[]): string => source.git("-C", join(top, "work"), ...rest);
  const run = (cwd: string, rest: readonly string[]): string =>
    execFileSync("git", [...rest], { cwd, env: source.env }).toString("latin1");
  const holders = { modules: [join(top, "modules")], repositories: [] };
  const renew = (): void => renewRepositories(holders, top, run);
  const settings = (): string[] =>
    run(top, ["config", "--file", join(dir, "config"), "--list"])
      .trimEnd()
      .split("\n")
      .sort();
  return { top, dir, git, renew, settings, holders };
}

/** What a renewed repository sets that a clone does not. */
const AS_RECORDED = ["core.commitgraph=false", "core.usereplacerefs=false"];

function source(files: Record<string, string> = { "a.txt": "a\n" }): FixtureRepo {
  const repo = createFixtureRepo(files);
  onTestFinished(repo.cleanup);
  repo.git("config", "uploadpack.allowFilter", "true");
  return repo;
}

test.each([
  ["a clone", []],
  ["a shallow one", ["--depth", "1"]],
  ["a partial one", ["--filter=blob:none"]],
])("%s keeps its settings, its files and its history", (_what, args) => {
  const { git, renew, settings, top } = cloned(source(), "lib", ...args);
  const [before, log] = [settings(), git("log", "--format=%H", "--all")];
  renew();
  expect(settings()).toEqual([...before, ...AS_RECORDED].sort());
  expect(git("log", "--format=%H", "--all")).toBe(log);
  // It has no index: the setup command's checkout, or the driver's, writes one.
  git("read-tree", "HEAD");
  expect(git("status", "--porcelain")).toBe("");
  // A driver killed halfway does it again on resume.
  renew();
  expect(settings()).toEqual([...before, ...AS_RECORDED].sort());
  expect(readdirSync(top).sort()).toEqual(["modules", "work"]);
});

test("what names a program goes: hooks, settings, included files, info, config.worktree and commondir", () => {
  const { git, renew, settings, dir } = cloned(source());
  // The URL of a submodule of its own stays: without it a setup command with no `--init` passes over that one.
  git("config", "submodule.vendor.url", "/vendor");
  const before = settings();
  const program = "touch ran";
  for (const [key, value] of [
    ["filter.x.smudge", program],
    ["core.hooksPath", "/elsewhere"],
    ["core.fsmonitor", program],
    ["core.sshCommand", program],
    ["hook.x.command", program],
    ["include.path", "more"],
    ["submodule.vendor.update", `!${program}`],
    ["remote.origin.uploadpack", program],
    ["remote.origin.vcs", "ext"],
    ["extensions.worktreeConfig", "true"],
  ] as const)
    git("config", "--file", join(dir, "config"), key, value);
  for (const file of [
    "hooks/post-checkout",
    "info/attributes",
    "info/sparse-checkout",
    "config.worktree",
    "rebase-merge/git-rebase-todo",
  ]) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), "x\n", { mode: 0o755 });
  }
  renew();
  expect(settings()).toEqual([...before, ...AS_RECORDED].sort());
  for (const file of [
    "hooks/post-checkout",
    "info/attributes",
    "info/sparse-checkout",
    "config.worktree",
    "rebase-merge",
    "index",
  ])
    expect(existsSync(join(dir, file)), file).toBe(false);
});

test("a commit of a branch, a stash and Git LFS's store stay, and a ref or a commit graph that shows another tree does not count", () => {
  const { git, renew, dir, top } = cloned(source());
  writeFileSync(join(top, "work/a.txt"), "b\n");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "stash", "--quiet");
  git("branch", "kept");
  mkdirSync(join(dir, "lfs/objects"), { recursive: true });
  writeFileSync(join(dir, "lfs/objects/x"), "content");
  const empty = git("hash-object", "-t", "tree", "-w", "/dev/null").trim();
  git("replace", git("rev-parse", "HEAD^{tree}").trim(), empty);
  expect(git("ls-tree", "HEAD")).toBe("");
  renew();
  expect(git("ls-tree", "--name-only", "HEAD")).toBe("a.txt\n");
  expect(git("rev-parse", "--verify", "kept")).toBe(git("rev-parse", "HEAD"));
  expect(git("stash", "list")).toContain("stash@{0}");
  expect(readFileSync(join(dir, "lfs/objects/x"), "utf8")).toBe("content");
});

test("the hooks of a person's own template are those a clone gets", () => {
  const repo = source();
  const template = join(dirname(repo.dir), "template");
  mkdirSync(join(template, "hooks"), { recursive: true });
  writeFileSync(join(template, "hooks/post-checkout"), "#!/bin/sh\n", { mode: 0o755 });
  repo.env.GIT_TEMPLATE_DIR = template;
  const { renew, dir } = cloned(repo);
  writeFileSync(join(dir, "hooks/post-checkout"), "#!/bin/sh\ntouch ran\n");
  renew();
  expect(readFileSync(join(dir, "hooks/post-checkout"), "utf8")).toBe("#!/bin/sh\n");
});

describe("what git does not put under modules/", () => {
  test("a name with a slash and a submodule's own submodules are made again too", () => {
    const repo = source();
    const { top, dir, renew } = cloned(repo, "libs/one");
    mkdirSync(join(dir, "modules"));
    repo.git(
      ...ALLOW,
      "clone",
      "--quiet",
      "--separate-git-dir",
      join(dir, "modules/vendor"),
      `file://${repo.dir}`,
      join(top, "vendor"),
    );
    for (const at of [dir, join(dir, "modules/vendor")]) writeFileSync(join(at, "hooks/post-checkout"), "x");
    renew();
    for (const at of [dir, join(dir, "modules/vendor")]) {
      expect(existsSync(join(at, "HEAD"))).toBe(true);
      expect(existsSync(join(at, "hooks/post-checkout"))).toBe(false);
    }
  });

  test("a symbolic link goes, and what it names stays", () => {
    const { top, dir, renew } = cloned(source());
    const persons = join(top, "persons");
    mkdirSync(persons);
    writeFileSync(join(persons, "config"), "mine");
    symlinkSync(persons, join(top, "modules/other"));
    rmSync(join(dir, "config"));
    symlinkSync(join(persons, "config"), join(dir, "config"));
    symlinkSync(persons, join(dir, "modules"));
    renew();
    expect(existsSync(join(top, "modules/other"))).toBe(false);
    expect(existsSync(join(dir, "modules"))).toBe(false);
    expect(readdirSync(persons)).toEqual(["config"]);
    expect(readFileSync(join(persons, "config"), "utf8")).toBe("mine");
  });

  test("a directory with a HEAD and a commondir but no objects of its own goes, so that git clones one there", () => {
    const { top, dir, renew, git } = cloned(source());
    const borrowed = join(top, "modules/borrowed");
    mkdirSync(borrowed);
    writeFileSync(join(borrowed, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(borrowed, "commondir"), `${dir}\n`);
    renew();
    expect(existsSync(borrowed)).toBe(false);
    expect(git("rev-parse", "--verify", "HEAD")).not.toBe("");
  });
});

describe("what a turn changed so that git takes the directory for no repository, or for another", () => {
  test("a HEAD that is a symbolic link to a ref, as git writes it with core.preferSymlinkRefs, stays that ref", () => {
    const { git, renew, dir } = cloned(source());
    git("-c", "core.preferSymlinkRefs=true", "checkout", "--quiet", "-b", "work");
    rmSync(join(dir, "HEAD"));
    symlinkSync("refs/heads/work", join(dir, "HEAD"));
    git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "only here",
    );
    const only = git("rev-parse", "HEAD");
    renew();
    expect(git("rev-parse", "HEAD")).toBe(only);
    expect(git("symbolic-ref", "HEAD")).toBe("refs/heads/work\n");
  });

  // git keeps no submodule's repository in another one, and tells that by these.
  test.each<[string, (dir: string) => void]>([
    ["a HEAD git does not read", (dir) => writeFileSync(join(dir, "HEAD"), "x\n")],
    ["no HEAD", (dir) => rmSync(join(dir, "HEAD"))],
    [
      "a directory in the place of HEAD",
      (dir) => {
        rmSync(join(dir, "HEAD"));
        mkdirSync(join(dir, "HEAD"));
      },
    ],
    [
      "HEAD renamed to head",
      (dir) => {
        renameSync(join(dir, "HEAD"), join(dir, "other"));
        renameSync(join(dir, "other"), join(dir, "head"));
      },
    ],
    ["a HEAD whose ref: is in capitals", (dir) => writeFileSync(join(dir, "HEAD"), "REF: refs/heads/main\n")],
    ["a HEAD with a space that is none to git", (dir) => writeFileSync(join(dir, "HEAD"), "ref:\vrefs/heads/main\n")],
    [
      "a HEAD whose ref is past what git reads",
      (dir) => writeFileSync(join(dir, "HEAD"), `ref:${" ".repeat(247)}refs/heads/main\n`),
    ],
    ["no refs/", (dir) => rmSync(join(dir, "refs"), { recursive: true })],
    [
      "a file in the place of refs/",
      (dir) => {
        rmSync(join(dir, "refs"), { recursive: true });
        writeFileSync(join(dir, "refs"), "");
      },
    ],
    [
      "a directory in the place of config",
      (dir) => {
        rmSync(join(dir, "config"));
        mkdirSync(join(dir, "config"));
      },
    ],
  ])("one with %s is a repository to git again, with its commits", (_what, damage) => {
    const { git, renew, dir, top } = cloned(source());
    const commit = git("rev-parse", "HEAD").trim();
    damage(dir);
    renew();
    const run = (...args: string[]): string =>
      execFileSync("git", [`--git-dir=${dir}`, ...args], { cwd: top }).toString();
    expect(run("cat-file", "-t", commit)).toBe("commit\n");
  });

  test("the new settings are in the file git reads, whatever letter case a turn gave its name", () => {
    const { git, renew, dir } = cloned(source());
    renameSync(join(dir, "config"), join(dir, "other"));
    renameSync(join(dir, "other"), join(dir, "CONFIG"));
    renew();
    expect(readdirSync(dir)).toContain("config");
    expect(readdirSync(dir)).not.toContain("CONFIG");
    expect(git("config", "core.useReplaceRefs")).toBe("false\n");
  });

  // macOS takes no such name.
  test.runIf(process.platform === "linux")("one whose name is not UTF-8 is refused, and says so", () => {
    const { top, dir, renew } = cloned(source());
    renameSync(dir, Buffer.concat([Buffer.from(join(top, "modules/caf")), Buffer.of(0xe9)]));
    const modules = JSON.stringify(join(top, "modules"));
    expect(renew).toThrow(`cannot read ${modules}: the name of a directory in it is not UTF-8`);
  });

  test("modules/ itself is none, whatever is in it", () => {
    const { top, dir, renew } = cloned(source(), "objects/lib");
    writeFileSync(join(top, "modules/HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(dir, "hooks/post-checkout"), "x");
    renew();
    expect(existsSync(join(top, "modules/HEAD"))).toBe(false);
    expect(existsSync(join(dir, "HEAD"))).toBe(true);
    expect(existsSync(join(dir, "hooks/post-checkout"))).toBe(false);
  });
});

describe("what can be the only copy of something is not deleted", () => {
  /** True when the file system of the temporary directory does not tell letter case apart, as macOS's does not by default. */
  const folds = ((): boolean => {
    const dir = mkdtempSync(join(tmpdir(), "pharn-loop-folds-"));
    mkdirSync(join(dir, "a"));
    const found = existsSync(join(dir, "A"));
    rmSync(dir, { recursive: true });
    return found;
  })();
  const AS = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  const type = (dir: string, commit: string): string =>
    execFileSync("git", [`--git-dir=${dir}`, `--work-tree=${dir}`, "cat-file", "-t", commit]).toString();
  /** The one directory a round made in `top` for what it moved out of git's way. */
  const leftIn = (top: string): string => {
    const left = readdirSync(top).filter((name) => name.startsWith("pharn-loop-left-"));
    expect(left).toHaveLength(1);
    return join(top, left[0] ?? "");
  };

  test.each(["assets/objects/pack", "assets/objects/pack/one"])(
    "a submodule named %s makes no repository of the directory that holds it and the ones beside it",
    (name) => {
      const repo = source();
      const { top, dir, git, renew } = cloned(repo, name);
      const beside = join(top, "modules/assets/textures");
      repo.git(...ALLOW, "clone", "--quiet", "--separate-git-dir", beside, `file://${repo.dir}`, join(top, "beside"));
      repo.git("-C", join(top, "beside"), ...AS, "commit", "--quiet", "--allow-empty", "--message", "only here");
      const only = repo.git("-C", join(top, "beside"), "rev-parse", "HEAD").trim();
      renew();
      expect(readdirSync(join(top, "modules/assets")).sort()).toEqual(["objects", "textures"]);
      expect(type(beside, only)).toBe("commit\n");
      expect(type(dir, git("rev-parse", "HEAD").trim())).toBe("commit\n");
    },
  );

  test.runIf(folds).each(["objects", "refs", "packed-refs", "logs", "lfs", "modules"])(
    "%s in capitals, which git reads where the file system does not tell letter case apart, stays",
    (name) => {
      const repo = source();
      const { top, dir, git, renew } = cloned(repo);
      git("branch", "kept");
      writeFileSync(join(top, "work/a.txt"), "b\n");
      git(...AS, "stash", "--quiet");
      if (name === "packed-refs") git("pack-refs", "--all");
      for (const at of ["lfs/objects", "modules"]) mkdirSync(join(dir, at), { recursive: true });
      writeFileSync(join(dir, "lfs/objects/x"), "content");
      const vendor = join(dir, "modules/vendor");
      repo.git(...ALLOW, "clone", "--quiet", "--separate-git-dir", vendor, `file://${repo.dir}`, join(top, "vendor"));
      const seen = (): string[] => [
        git("for-each-ref"),
        git("reflog", "show", "refs/stash"),
        readFileSync(join(dir, "lfs/objects/x"), "utf8"),
        type(vendor, git("rev-parse", "HEAD").trim()),
      ];
      const before = seen();
      renameSync(join(dir, name), join(dir, "other"));
      renameSync(join(dir, "other"), join(dir, name.toUpperCase()));
      expect(seen()).toEqual(before);
      renew();
      expect(seen()).toEqual(before);
      expect(readdirSync(dir)).toContain(name);
    },
  );

  test("a directory that is no repository any more is moved beside modules/ whole, so that git clones one there", () => {
    const { top, dir, git, renew } = cloned(source());
    const commit = git("rev-parse", "HEAD").trim();
    rmSync(join(dir, "HEAD"));
    renameSync(join(dir, "objects/pack"), join(dir, "objects/packs"));
    renew();
    expect(existsSync(dir)).toBe(false);
    const left = join(leftIn(top), "modules/lib");
    renameSync(join(left, "objects/packs"), join(left, "objects/pack"));
    writeFileSync(join(left, "HEAD"), "ref: refs/heads/main\n");
    expect(type(left, commit)).toBe("commit\n");
    // Nothing is left to move the next time.
    renew();
    leftIn(top);
  });

  test("a directory git does not put in a repository is moved too, such as the one an objects link names", () => {
    const { top, dir, git, renew } = cloned(source());
    const commit = git("rev-parse", "HEAD").trim();
    renameSync(join(dir, "objects"), join(dir, "store"));
    symlinkSync("store", join(dir, "objects"));
    renew();
    const left = join(leftIn(top), "modules/lib");
    expect(readdirSync(left)).toEqual(["store"]);
    expect(readdirSync(join(left, "store"))).toContain("pack");
    renameSync(join(left, "store"), join(dir, "store"));
    expect(type(dir, commit)).toBe("commit\n");
  });

  test("the file a packed-refs link names, a linked worktree's own submodules and a directory in hooks/ are moved too", () => {
    const repo = source();
    const { top, dir, git, renew } = cloned(repo);
    const commit = git("rev-parse", "HEAD").trim();
    git("branch", "kept");
    git("pack-refs", "--all");
    renameSync(join(dir, "packed-refs"), join(dir, "packed.real"));
    symlinkSync("packed.real", join(dir, "packed-refs"));
    const inner = join(dir, "worktrees/w/modules/inner");
    mkdirSync(dirname(inner), { recursive: true });
    repo.git(...ALLOW, "clone", "--quiet", "--separate-git-dir", inner, `file://${repo.dir}`, join(top, "inner"));
    mkdirSync(join(dir, "hooks/store"), { recursive: true });
    writeFileSync(join(dir, "hooks/store/x"), "content");
    renew();
    const left = join(leftIn(top), "modules/lib");
    expect(readdirSync(left).sort()).toEqual(["hooks", "packed.real", "worktrees"]);
    expect(readFileSync(join(left, "packed.real"), "utf8")).toContain("refs/heads/kept");
    expect(type(join(left, "worktrees/w/modules/inner"), commit)).toBe("commit\n");
    expect(readFileSync(join(left, "hooks/store/x"), "utf8")).toBe("content");
    expect(existsSync(join(dir, "hooks/store"))).toBe(false);
  });

  test("what git writes again is deleted, and so is an empty directory: nothing is moved", () => {
    const { top, dir, git, renew } = cloned(source());
    // As an older `git init` makes it.
    mkdirSync(join(dir, "branches"));
    git("fetch", "--quiet");
    git("config", "extensions.worktreeConfig", "true");
    git("config", "--worktree", "user.name", "t");
    writeFileSync(join(dir, "config.pharn-loop"), "half");
    renew();
    expect(readdirSync(top).sort()).toEqual(["modules", "work"]);
    for (const name of ["branches", "index", "FETCH_HEAD", "config.worktree", "config.pharn-loop"])
      expect(existsSync(join(dir, name)), name).toBe(false);
  });

  test("in a .git directory in the work tree what is moved is in that directory, and stays there the next time", () => {
    const repo = source();
    const top = realpathSync(mkdtempSync(join(tmpdir(), "pharn-loop-own-")));
    onTestFinished(() => rmSync(top, { recursive: true, force: true }));
    repo.git(...ALLOW, "clone", "--quiet", `file://${repo.dir}`, join(top, "work"));
    const dir = join(top, "work/.git");
    const holders = { modules: [], repositories: [dir] };
    const renew = (): void =>
      renewRepositories(holders, top, (cwd, args) =>
        execFileSync("git", [...args], { cwd, env: repo.env }).toString("latin1"),
      );
    mkdirSync(join(dir, "annex"));
    writeFileSync(join(dir, "annex/x"), "content");
    renew();
    renew();
    expect(readFileSync(join(leftIn(dir), "annex/x"), "utf8")).toBe("content");
    expect(existsSync(join(dir, "annex"))).toBe(false);
  });

  test("a push URL stays, such as one that keeps a push from the real repository", () => {
    const { git, renew } = cloned(source());
    git("remote", "set-url", "--push", "origin", "no_push");
    renew();
    expect(git("remote", "get-url", "--push", "origin")).toBe("no_push\n");
  });
});

test("configText writes what git reads back: quotes, a comment's signs, line ends and a dot in a name", () => {
  const repo = source();
  const settings: [string, string][] = [
    ['remote.or"i\\g.in.url', 'a "b" \\c\n\td # x ; y  '],
    ["branch.a.b.merge", " lead"],
    ["core.worktree", "../x"],
  ];
  const file = join(repo.dir, "text");
  writeFileSync(file, configText(settings), "latin1");
  const read = repo.git("config", "--file", file, "--null", "--list");
  expect(read.split("\0").filter(Boolean)).toEqual(settings.map(([key, value]) => `${key}\n${value}`));
});

describe("setupCommandEnv", () => {
  test("has git read no commit-graph file, and changes nothing else, when the repository names no program", () => {
    const repo = source();
    expect(setupCommandEnv(repo.dir, repo.env)).toEqual({
      ...repo.env,
      GIT_CONFIG_PARAMETERS: "'core.commitGraph'='false'",
    });
  });

  test("reads the repository's configuration also when GIT_CONFIG names another file, which the command keeps", () => {
    const repo = source();
    repo.git("config", "submodule.lib.update", "!touch ran");
    const other = join(dirname(repo.dir), "other");
    writeFileSync(other, "");
    const env = setupCommandEnv(repo.dir, { ...repo.env, GIT_CONFIG: other });
    expect(env.GIT_CONFIG).toBe(other);
    expect(env.GIT_CONFIG_PARAMETERS).toContain("'submodule.lib.update'='checkout'");
  });

  test("turns off an update command, an fsmonitor and a git directory only the repository's own configuration names", () => {
    const repo = source();
    for (const [key, value] of [
      ["submodule.lib.update", "!touch ran"],
      ["submodule.other.update", "none"],
      ["submodule.lib.gitdir", "/elsewhere/modules/lib"],
      ["core.fsmonitor", "touch ran"],
    ] as const)
      repo.git("config", key, value);
    const env = setupCommandEnv(repo.dir, repo.env);
    const read = (key: string): string => execFileSync("git", ["config", key], { cwd: repo.dir, env }).toString();
    expect(read("submodule.lib.update")).toBe("checkout\n");
    expect(read("submodule.other.update")).toBe("none\n");
    expect(read("submodule.lib.gitdir")).toBe(`${createGit(repo.env).commonDir(repo.dir)}/modules/lib\n`);
    expect(read("core.fsmonitor")).toBe("\n");
  });

  test("leaves the ones of a person's global configuration", () => {
    const repo = source();
    const global = join(dirname(repo.dir), "gitconfig");
    repo.git("config", "--file", global, "submodule.lib.update", "!mine");
    repo.env.GIT_CONFIG_GLOBAL = global;
    repo.git("config", "submodule.lib.update", "!turn");
    const env = setupCommandEnv(repo.dir, repo.env);
    expect(execFileSync("git", ["config", "submodule.lib.update"], { cwd: repo.dir, env }).toString()).toBe("!mine\n");
  });

  test("leaves the fsmonitor of a person's global configuration, whatever the repository's own names", () => {
    const repo = source();
    const global = join(dirname(repo.dir), "gitconfig");
    repo.git("config", "--file", global, "core.fsmonitor", "mine");
    repo.env.GIT_CONFIG_GLOBAL = global;
    repo.git("config", "core.fsmonitor", "turn");
    const env = setupCommandEnv(repo.dir, repo.env);
    expect(execFileSync("git", ["config", "core.fsmonitor"], { cwd: repo.dir, env }).toString()).toBe("mine\n");
  });
});

describe("which directories are the run's", () => {
  /** A directory with `real/deep`, `link`, which leads to it, and a file. */
  function place(): string {
    const top = realpathSync(mkdtempSync(join(tmpdir(), "pharn-loop-place-")));
    onTestFinished(() => rmSync(top, { recursive: true, force: true }));
    mkdirSync(join(top, "real/deep"), { recursive: true });
    mkdirSync(join(top, "reality"));
    symlinkSync(join(top, "real"), join(top, "link"));
    writeFileSync(join(top, "file"), "");
    return top;
  }

  test("directoryIn gives a directory with no link on the way, and no path that has a ..", () => {
    const top = place();
    expect(directoryIn(top, "real")).toBe(join(top, "real"));
    expect(directoryIn(top, "real/deep")).toBe(join(top, "real/deep"));
    for (const below of [
      "link",
      "link/deep",
      "file",
      "file/deep",
      "none",
      "none/deep",
      "..",
      "real/../real",
      "real/..",
    ])
      expect(directoryIn(top, below), below).toBeNull();
  });

  test("isRenewed follows every link of the repository's path, and holds of those a round makes again", () => {
    const top = place();
    const repository = (at: string): void => {
      mkdirSync(join(top, at, "objects"), { recursive: true });
      writeFileSync(join(top, at, "HEAD"), "ref: refs/heads/main\n");
    };
    const inside = ["real/lib", "real/libs/one", "real/lib/modules/vendor", "own/.git", "own/.git/modules/sub/deep"];
    // In a place of a repository where git keeps none, or in no holder.
    const outside = [
      "real/lib/objects/x",
      "real/lib/lfs/x",
      "real/lib/modules/vendor/refs/x",
      "own/.git/logs/x",
      // What a round moved out of git's way: a turn cannot give a submodule a git directory there.
      "own/.git/pharn-loop-left-x/modules/lib",
      "reality/x",
    ];
    for (const at of [...inside, ...outside]) repository(at);
    symlinkSync(join(top, "reality/x"), join(top, "real/away"));
    const holders = { modules: [join(top, "real")], repositories: [join(top, "own/.git")] };
    for (const at of [...inside, "link/lib"]) expect(isRenewed(holders, join(top, at)), at).toBe(true);
    for (const at of [
      ...outside,
      "real/away",
      "real",
      "real/libs",
      "real/lib/modules",
      "own/.git/modules",
      ".",
      "file",
    ])
      expect(isRenewed(holders, join(top, at)), at).toBe(false);
    // One that only looks like one, as a turn can make `modules/`.
    repository("real");
    expect(isRenewed(holders, join(top, "real"))).toBe(false);
    expect(isRenewed({ modules: [], repositories: [] }, join(top, "real/lib"))).toBe(false);
  });
});
