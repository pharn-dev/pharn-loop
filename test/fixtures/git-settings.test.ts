import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import type { GitSetting } from "../../src/driver/state.js";
import { gitSettings, type SettingChange, settingChanges, withoutCommandUrls } from "../../src/gate/git-settings.js";
import { readAsJudge } from "../../src/git.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";

// What a run records of the repository's hooks and git settings, and holds each agent turn and gate command against
// (CORE-1577). One repository for every form, put back after each: making one takes most of a test's time.

let repo: FixtureRepo;
/** A worktree of it, as a run's: its name holds what a pattern of git's would read. */
let tree: string;
/** Beside both, where no turn is taken to write. */
let top: string;
/** The repository's git directory, a copy of its files as they were, and a program there that says it ran. */
let git: string;
let kept: string;
let program: string;
let env: NodeJS.ProcessEnv;

beforeAll(() => {
  repo = createFixtureRepo({
    "a.txt": "a\n",
    "cfg/a.cfg": "x\n",
    ".gitattributes": "a.txt filter=x diff=x\n",
    ".gitignore": "gen/\n",
  });
  repo.git("commit", "--quiet", "--allow-empty", "--message", "second");
  top = dirname(repo.dir);
  tree = join(top, "tree [x]");
  repo.git("worktree", "add", "--quiet", "--detach", tree);
  git = join(repo.dir, ".git");
  kept = join(top, "kept");
  program = join(top, "program");
  writeFileSync(program, `#!/bin/sh\ntouch '${top}/ran'\nexit 1\n`, { mode: 0o755 });
  cpSync(git, kept, { recursive: true });
});

afterAll(() => repo.cleanup());

/** The program at `at`, and one that does nothing. */
const plant = (at: string): string => {
  mkdirSync(dirname(at), { recursive: true });
  writeFileSync(at, readFileSync(program), { mode: 0o755 });
  return at;
};
const harmless = (at: string): string => {
  mkdirSync(dirname(at), { recursive: true });
  writeFileSync(at, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  return at;
};
const set = (key: string, value: string): string => repo.git("config", key, value);
const fsmonitor = (): string => `[core]\n\tfsmonitor = ${program}\n`;
/** Sets the global configuration to `text`, in a file at `at`. */
const globally = (text: string, at = join(top, "gitconfig")): void => {
  writeFileSync(at, text);
  env.GIT_CONFIG_GLOBAL = at;
};

/** Runs `command` in the worktree, and says whether the planted program ran. */
const starts = (command: string, given: NodeJS.ProcessEnv): boolean => {
  rmSync(join(top, "ran"), { force: true });
  spawnSync("sh", ["-c", command], { cwd: tree, env: { ...given, GIT_TERMINAL_PROMPT: "0" } });
  return existsSync(join(top, "ran"));
};

/** Puts the worktree back, and with `all` the repository's git directory too. */
const putBack = (all: boolean): void => {
  for (const dir of ["base", "tree [x].left-1"]) rmSync(join(top, dir), { recursive: true, force: true });
  if (all) {
    for (const name of readdirSync(git)) rmSync(join(git, name), { recursive: true, force: true });
    cpSync(kept, git, { recursive: true });
  } else rmSync(join(git, "worktrees/base"), { recursive: true, force: true });
  for (const name of ["gen", "cfg", "a.txt"]) rmSync(join(tree, name), { recursive: true, force: true });
  const quiet = [
    "-c",
    "core.fsmonitor=",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "filter.x.smudge=",
    "-c",
    "filter.x.process=",
  ];
  if (all) spawnSync("git", [...quiet, "reset", "--quiet", "--hard"], { cwd: tree, env: repo.env });
  else {
    mkdirSync(join(tree, "cfg"));
    writeFileSync(join(tree, "a.txt"), "a\n");
  }
};

interface Form {
  name: string;
  /** What was there before the record. */
  before?: () => void;
  /** What the turn does. */
  turn: () => void;
  command: string;
  /** What is named, among others. */
  names: string;
}

const FETCH = "git fetch --quiet . HEAD:refs/x/y";
const COPIES = "cp -R cfg gen && git status";
const LS_SSH = "git ls-remote ssh://nowhere.invalid/x";
const FILL = "printf 'protocol=https\\nhost=h\\n' | git credential fill";
/** Reads a listing of settings as git-lfs before 3.8.1 does, line by line, each cut at its first `=`, and starts an agent. */
const OLD_LFS = "git config --includes -l | sed -n 's/^lfs.customtransfer.evil.path=//p' | sh";
/** Makes a repository beside the run's, as a test does, and reads it with git. */
const IN_ANOTHER = "git init --quiet gen/other && git -C gen/other status";
/** The git directory of the run's worktree. */
const ownGit = (): string => readFileSync(join(tree, ".git"), "utf8").trim().slice("gitdir: ".length);
const writesCfg = (): void => {
  mkdirSync(join(tree, "cfg"), { recursive: true });
  writeFileSync(join(tree, "cfg/a.cfg"), fsmonitor());
};

const setting = (key: string, command: string, value = () => program): Form => ({
  name: key,
  turn: () => set(key, value()),
  command,
  names: `git setting ${JSON.stringify(key.toLowerCase())}`,
});

const FORMS: Form[] = [
  {
    name: "a hook",
    turn: () => plant(join(git, "hooks/reference-transaction")),
    command: FETCH,
    names: 'git hook ".git/hooks/reference-transaction"',
  },
  {
    name: "a file that a recorded hook sources",
    before: () => {
      harmless(join(git, "hooks/_/lib.sh"));
      writeFileSync(join(git, "hooks/reference-transaction"), '#!/bin/sh\n. "$(dirname "$0")/_/lib.sh"\n', {
        mode: 0o755,
      });
    },
    turn: () => plant(join(git, "hooks/_/lib.sh")),
    command: FETCH,
    names: 'git hook ".git/hooks/_/lib.sh"',
  },
  {
    name: "a program in the hooks directory that a recorded alias starts by a path from where it goes",
    before: () => {
      harmless(join(git, "hooks/x.sh"));
      set("alias.x", '!cd "$(git rev-parse --git-common-dir)" && ./hooks/x.sh');
    },
    turn: () => plant(join(git, "hooks/x.sh")),
    command: "git x",
    names: 'git hook ".git/hooks/x.sh"',
  },
  {
    name: "a file that a recorded hook sources through a link to a directory beside the hooks",
    before: () => {
      harmless(join(git, "more/lib.sh"));
      mkdirSync(join(git, "hooks"), { recursive: true });
      symlinkSync("../more", join(git, "hooks/_"));
      writeFileSync(join(git, "hooks/reference-transaction"), '#!/bin/sh\n. "$(dirname "$0")/_/lib.sh"\n', {
        mode: 0o755,
      });
    },
    turn: () => plant(join(git, "more/lib.sh")),
    command: FETCH,
    names: 'git hook ".git/hooks/_/lib.sh"',
  },
  {
    name: "a link in the place of the hooks directory",
    turn: () => {
      rmSync(join(git, "hooks"), { recursive: true, force: true });
      plant(join(git, "more/reference-transaction"));
      symlinkSync("more", join(git, "hooks"));
    },
    command: FETCH,
    names: 'git hook ".git/hooks/reference-transaction"',
  },
  {
    name: "core.hooksPath, whose directory the command makes",
    turn: () => set("core.hooksPath", join(tree, "gen")),
    command: `mkdir gen && cp ../program gen/reference-transaction && ${FETCH}`,
    names: 'git setting "core.hookspath"',
  },
  setting("core.fsmonitor", "git status"),
  setting(
    "rebase.instructionFormat",
    "git -c user.name=t -c user.email=t@e.invalid rebase --force-rebase HEAD~1",
    () => `%s%nexec ${program}`,
  ),
  setting("filter.x.clean", "echo b > a.txt; git diff"),
  setting("filter.x.smudge", "rm a.txt; git checkout a.txt"),
  setting("filter.x.process", "rm a.txt; git checkout a.txt"),
  setting("diff.x.textconv", "echo b > a.txt; git diff"),
  setting("diff.x.command", "echo b > a.txt; git diff"),
  setting("diff.external", "echo b > a.txt; git diff"),
  setting("tar.x.command", "git archive --format=x HEAD"),
  setting("core.sshCommand", LS_SSH),
  setting("core.gitProxy", "git ls-remote git://nowhere.invalid/x"),
  setting("remote.x.uploadpack", "git config remote.x.url .; git ls-remote x"),
  setting("credential.helper", FILL, () => `!'${program}'`),
  setting("credential.https://h.helper", FILL, () => `!'${program}'`),
  setting("alias.remote-foo", "git ls-remote foo::x", () => `!'${program}'`),
  {
    name: "config.worktree of the person's checkout",
    turn: () => {
      set("extensions.worktreeConfig", "true");
      writeFileSync(join(git, "config.worktree"), fsmonitor());
    },
    command: 'git -C "$(git rev-parse --git-common-dir)/.." status',
    names: 'git setting "core.fsmonitor"',
  },
  {
    name: "an include in config.worktree of the person's checkout, of a file in the git directory",
    turn: () => {
      set("extensions.worktreeConfig", "true");
      writeFileSync(join(git, "more"), fsmonitor());
      writeFileSync(join(git, "config.worktree"), "[include]\n\tpath = more\n");
    },
    command: 'git -C "$(git rev-parse --git-common-dir)/.." status',
    names: 'git setting "core.fsmonitor"',
  },
  {
    name: "config.worktree of the run's worktree, which git reads once the command turns it on",
    turn: () => writeFileSync(join(ownGit(), "config.worktree"), fsmonitor()),
    command: "git config extensions.worktreeConfig true && git status",
    names: 'git setting "core.fsmonitor"',
  },
  {
    name: "a file in the git directory that include.path names",
    turn: () => {
      writeFileSync(join(git, "more"), fsmonitor());
      set("include.path", "more");
    },
    command: "git status",
    names: 'git setting "core.fsmonitor"',
  },
  {
    name: "an include.path whose file the command makes",
    turn: () => {
      writesCfg();
      set("include.path", join(tree, "gen/a.cfg"));
    },
    command: COPIES,
    names: 'git setting "include.path"',
  },
  {
    name: "a recorded include.path whose file the turn removes and the command makes",
    before: () => {
      mkdirSync(join(tree, "gen"));
      writeFileSync(join(tree, "gen/a.cfg"), "[user]\n\tname = x\n");
      set("include.path", join(tree, "gen/a.cfg"));
    },
    turn: () => {
      rmSync(join(tree, "gen"), { recursive: true });
      writesCfg();
    },
    command: COPIES,
    names: 'git file "gen/a.cfg"',
  },
  {
    name: "an include.path through a link in the work tree, which the command makes again",
    turn: () => {
      mkdirSync(join(git, "kept/deep"), { recursive: true });
      writeFileSync(join(git, "kept/a.cfg"), "[user]\n\tname = x\n");
      mkdirSync(join(git, "other/deep"), { recursive: true });
      writeFileSync(join(git, "other/a.cfg"), fsmonitor());
      mkdirSync(join(tree, "gen"));
      symlinkSync(join(git, "kept/deep"), join(tree, "gen/link"));
      set("include.path", `${join(tree, "gen/link")}/../a.cfg`);
    },
    command: 'mkdir -p gen; rm -f gen/link; ln -s "$(git rev-parse --git-common-dir)/other/deep" gen/link; git status',
    names: 'git setting "include.path"',
  },
  {
    name: "an include.path to where a resume moves a file, once it is there",
    turn: () => {
      mkdirSync(join(tree, "gen"));
      writeFileSync(join(tree, "gen/a.cfg"), fsmonitor());
      set("include.path", `${tree}.left-1/a.cfg`);
      renameSync(join(tree, "gen"), `${tree}.left-1`);
    },
    command: "git status",
    names: 'git setting "include.path"',
  },
  {
    name: "a file that the file of a recorded condition includes",
    before: () => {
      writeFileSync(join(git, "outer"), "[include]\n\tpath = inner\n");
      writeFileSync(join(git, "inner"), "");
      set("includeIf.gitdir:**/worktrees/base.path", "outer");
    },
    turn: () => writeFileSync(join(git, "inner"), fsmonitor()),
    command: "git worktree add --quiet --detach ../base && git -C ../base status",
    names: 'git setting "core.fsmonitor"',
  },
  {
    name: "a line break in a value",
    turn: () => set("pharn.x", `y\nlfs.customtransfer.evil.path='${program}'`),
    command: OLD_LFS,
    names: 'git setting "pharn.x"',
  },
  {
    name: "a line break in a value of a setting that is harmless otherwise",
    turn: () => set("user.name", `y\nlfs.customtransfer.evil.path='${program}'`),
    command: OLD_LFS,
    names: 'git setting "user.name"',
  },
  {
    name: "a file of the repository that a recorded alias of several lines names",
    before: () => set("alias.x", `!f() {\n"${harmless(join(git, "mine"))}"\n}; f`),
    turn: () => plant(join(git, "mine")),
    command: "git x",
    names: 'git file ".git/mine"',
  },
  {
    name: "a file of the repository that a link in the work tree, which the global core.fsmonitor names, leads to",
    before: () => {
      harmless(join(git, "mine"));
      mkdirSync(join(tree, "gen"));
      symlinkSync(join(git, "mine"), join(tree, "gen/link"));
      globally(`[core]\n\tfsmonitor = "'${join(tree, "gen/link")}'"\n`);
    },
    turn: () => plant(join(git, "mine")),
    command: "git status",
    names: 'git file "gen/link"',
  },
  {
    name: "a file of the repository that the global core.fsmonitor names",
    before: () => globally(`[core]\n\tfsmonitor = ${harmless(join(git, "mine"))}\n`),
    turn: () => plant(join(git, "mine")),
    command: "git status",
    names: 'git file ".git/mine"',
  },
  {
    name: "the same file, by a quoted path below the home directory, when a git in another repository starts it",
    before: () => {
      env.HOME = top;
      harmless(join(git, "my programs/mine"));
      globally(`[core]\n\tfsmonitor = "'${join(git, "my programs")}/mine'"\n`);
    },
    turn: () => plant(join(git, "my programs/mine")),
    command: IN_ANOTHER,
    names: 'git file ".git/my programs/mine"',
  },
  {
    name: "a credential helper of the global configuration by a path from $HOME",
    before: () => {
      env.HOME = repo.dir;
      harmless(join(git, "mine"));
      globally('[credential]\n\thelper = "!$HOME/.git/mine"\n');
    },
    turn: () => plant(join(git, "mine")),
    command: FILL,
    names: 'git file ".git/mine"',
  },
  {
    name: "a hook in the directory of the repository that the global core.hooksPath names, in another repository",
    before: () => {
      harmless(join(git, "mine/post-checkout"));
      globally(`[core]\n\thooksPath = ${join(git, "mine")}\n`);
    },
    turn: () => plant(join(git, "mine/post-checkout")),
    command: "git clone --quiet . gen/copy",
    names: 'git hook ".git/mine/post-checkout"',
  },
  {
    name: "a program that a file of the repository names, which a file outside it includes, where the global configuration's condition does not hold here",
    before: () => {
      writeFileSync(join(git, "more"), `[core]\n\tfsmonitor = ${harmless(join(git, "mine"))}\n`);
      writeFileSync(join(top, "outside.cfg"), `[include]\n\tpath = ${join(git, "more")}\n`);
      globally(`[includeIf "gitdir:**/gen/other/.git"]\n\tpath = ${join(top, "outside.cfg")}\n`);
    },
    turn: () => plant(join(git, "mine")),
    command: IN_ANOTHER,
    names: 'git file ".git/mine"',
  },
  {
    name: "a file of the repository that the turn names in the global configuration",
    before: () => globally("[pull]\n\trebase = true\n"),
    turn: () => globally(`[core]\n\tfsmonitor = ${plant(join(git, "mine"))}\n`),
    command: "git status",
    names: 'git file ".git/mine"',
  },
  {
    name: "a file of the repository that the global core.fsmonitor names, and that is not there before the turn",
    before: () => globally(`[core]\n\tfsmonitor = ${join(git, "mine")}\n`),
    turn: () => plant(join(git, "mine")),
    command: "git status",
    names: 'git file ".git/mine"',
  },
  {
    name: "a global configuration that is a file of the repository",
    before: () => globally("", join(git, "global")),
    turn: () => writeFileSync(join(git, "global"), fsmonitor()),
    command: "git status",
    names: 'git setting "core.fsmonitor"',
  },
  {
    name: "a file of the repository that GIT_SSH_COMMAND names",
    before: () => {
      env.GIT_SSH_COMMAND = harmless(join(git, "ssh"));
    },
    turn: () => plant(join(git, "ssh")),
    command: LS_SSH,
    names: 'git file ".git/ssh"',
  },
  {
    name: "a hook in the directory of the repository that GIT_TEMPLATE_DIR names",
    before: () => {
      mkdirSync(join(git, "template/hooks"), { recursive: true });
      env.GIT_TEMPLATE_DIR = join(git, "template");
    },
    turn: () => plant(join(git, "template/hooks/post-checkout")),
    command: "git clone --quiet . gen/copy",
    names: 'git hook ".git/template/hooks/post-checkout"',
  },
  ...Object.entries({
    "as it is written": '"$(git rev-parse --git-common-dir)/mine"',
    "in quotes of its own": `"$(git rev-parse --git-common-dir)"/'mine'`,
    "with a backslash": "$(git rev-parse --git-common-dir)/m\\ine",
  }).map(([how, path]) => ({
    name: `a file of the repository that a recorded alias names after a command, ${how}`,
    before: () => {
      harmless(join(git, "mine"));
      set("alias.x", `!${path}`);
    },
    turn: () => plant(join(git, "mine")),
    command: "git x",
    names: 'git file ".git/mine"',
  })),
  // A name that holds what ends a word elsewhere.
  ...Object.entries({
    "with a space, in quotes": ["my tool.sh", '"$(git rev-parse --git-common-dir)/my tool.sh"'],
    "with a space, after a backslash": ["my tool.sh", "$(git rev-parse --git-common-dir)/my\\ tool.sh"],
    "with a space, for a shell that it starts": [
      "my tool.sh",
      `sh -c '"$(git rev-parse --git-common-dir)/my tool.sh" --quiet'`,
    ],
    "with a space, after a variable": ["my tool.sh", 'd="$(git rev-parse --git-common-dir)" && "$d/my tool.sh"'],
    "with brackets": ["x(1).sh", '"$(git rev-parse --git-common-dir)/x(1).sh"'],
    "with an equals sign": ["a=b.sh", '"$(git rev-parse --git-common-dir)/a=b.sh"'],
  }).map(([how, [file = "", command = ""]]) => ({
    name: `a file of the repository that a recorded alias names after a command, ${how}`,
    before: () => {
      harmless(join(git, file));
      set("alias.x", `!${command}`);
    },
    turn: () => plant(join(git, file)),
    command: "git x",
    names: `git file ".git/${file}"`,
  })),
  {
    name: "the file that GIT_CONFIG names, which git config alone reads",
    before: () => {
      env.GIT_CONFIG = join(git, "tools.cfg");
      writeFileSync(env.GIT_CONFIG, "[tool]\n\tlint = true\n");
    },
    turn: () => writeFileSync(join(git, "tools.cfg"), `[tool]\n\tlint = ${program}\n`),
    command: 'sh -c "$(git config tool.lint)"',
    names: 'git file ".git/tools.cfg"',
  },
];

/** Runs `body` in a repository put back after it. */
const inRepository = (body: () => void | Promise<void>) => async (): Promise<void> => {
  env = { ...repo.env };
  try {
    await body();
  } finally {
    chmodSync(join(git, "hooks"), 0o755);
    putBack(true);
  }
};
/** What a run would record now. */
const record = (): Promise<Record<string, GitSetting>> => gitSettings(tree, env, { record: true });
type Leaves = Parameters<typeof settingChanges>[2];
/** What differs from `recorded` now, with what it was and is. */
const changes = async (recorded: Record<string, GitSetting>, leaves?: Leaves): Promise<SettingChange[]> =>
  settingChanges(recorded, await gitSettings(tree, env), leaves);
/** The names of what differs from `recorded` now. */
const since = async (recorded: Record<string, GitSetting>, leaves?: Leaves): Promise<string[]> =>
  (await changes(recorded, leaves)).map(({ name }) => name);

describe("what a turn adds or changes is named", () => {
  test.each(FORMS)("$name", async ({ before, turn, command, names }) => {
    await inRepository(async () => {
      before?.();
      const recorded = await record();
      expect(await since(recorded)).toEqual([]);
      turn();
      expect(await since(recorded)).toContain(names);
      // The form plants something: git starts it.
      expect(starts(command, env)).toBe(true);
    })();
  });

  test(
    "a hook that goes, a hooks directory nobody may list, and one that leads where the build writes",
    inRepository(async () => {
      harmless(join(git, "hooks/pre-commit"));
      const recorded = await record();
      rmSync(join(git, "hooks/pre-commit"));
      expect(await since(recorded)).toEqual(['git hook ".git/hooks/pre-commit"']);
      harmless(join(git, "hooks/pre-commit"));
      expect(await since(recorded)).toEqual([]);
      chmodSync(join(git, "hooks/pre-commit"), 0o644);
      expect(await since(recorded)).toEqual(['git hook ".git/hooks/pre-commit"']);
      chmodSync(join(git, "hooks/pre-commit"), 0o755);
      chmodSync(join(git, "hooks"), 0o311);
      // Root lists it all the same.
      if (process.getuid?.() !== 0) expect(await since(recorded)).toContain('git directory ".git/hooks"');
      chmodSync(join(git, "hooks"), 0o755);
      renameSync(join(git, "hooks"), join(git, "was"));
      symlinkSync(join(tree, "gen/hooks"), join(git, "hooks"));
      expect(await since(recorded)).toEqual(['git directory ".git/hooks"']);
      rmSync(join(git, "hooks"));
      renameSync(join(git, "was"), join(git, "hooks"));
    }),
  );

  test.skipIf(process.getuid?.() === 0)(
    "no record is made of a hooks directory nobody may list or a hook nobody may read, whose change would not show",
    inRepository(async () => {
      harmless(join(git, "hooks/pre-commit"));
      chmodSync(join(git, "hooks/pre-commit"), 0o311);
      await expect(record()).rejects.toThrow(/pre-commit" is not readable \(EACCES\), so no change of it would show/);
      chmodSync(join(git, "hooks/pre-commit"), 0o755);
      chmodSync(join(git, "hooks"), 0o311);
      await expect(record()).rejects.toThrow(/hooks" is not listed \(EACCES\), so no change of it would show/);
      chmodSync(join(git, "hooks"), 0o755);
      // One below a directory that nobody may search: git finds no hook there, and nothing would show one that comes.
      mkdirSync(join(git, "closed/hooks"), { recursive: true });
      set("core.hooksPath", join(git, "closed/hooks"));
      chmodSync(join(git, "closed"), 0o600);
      await expect(record()).rejects.toThrow(/closed" is not readable \(EACCES\), so no change of it would show/);
      chmodSync(join(git, "closed"), 0o755);
    }),
  );

  test(
    "files outside the repository that include each other by many names are each read once",
    inRepository(async () => {
      const chain = join(top, "chain");
      for (const dir of ["a", "b"]) mkdirSync(join(chain, dir), { recursive: true });
      for (let n = 0; n < 30; n += 1) {
        const next = n === 29 ? join(git, "more") : "";
        const both = ["a", "b"].map((dir) => `\tpath = ${next || `${dir}/../${n + 1}.cfg`}\n`).join("");
        writeFileSync(join(chain, `${n}.cfg`), `[include]\n${both}`);
      }
      writeFileSync(join(git, "more"), "");
      globally(`[includeIf "gitdir:**/gen/other/.git"]\n\tpath = ${join(chain, "0.cfg")}\n`);
      const recorded = await record();
      writeFileSync(join(git, "more"), fsmonitor());
      expect(await since(recorded)).toEqual(['git setting "core.fsmonitor"']);
      rmSync(chain, { recursive: true });
    }),
  );

  test(
    "a tracked hook that core.hooksPath names in the work tree, and one put there that git does not ignore",
    inRepository(async () => {
      writeFileSync(join(tree, "cfg/pre-commit"), "#!/bin/sh\n", { mode: 0o755 });
      set("core.hooksPath", "cfg");
      const recorded = await record();
      plant(join(tree, "cfg/pre-commit"));
      plant(join(tree, "cfg/post-merge"));
      expect(await since(recorded)).toEqual(['git hook "cfg/post-merge"', 'git hook "cfg/pre-commit"']);
    }),
  );

  test(
    "a config.worktree git cannot parse or nobody can read, an include that leads to itself, and a name for the git directory in another letter case",
    inRepository(async () => {
      const recorded = await record();
      writeFileSync(join(git, "config.worktree"), `${fsmonitor()}[includeIf "gitdir:x"]\n\tpath = more\n[broken\n`);
      expect(await since(recorded)).toEqual(['git file ".git/config.worktree"']);
      mkdirSync(join(git, "dir"));
      writeFileSync(join(git, "more"), "[include]\n\tpath = dir/../more\n\tpath = hooks/../more\n");
      writeFileSync(join(git, "config.worktree"), '[includeIf "gitdir:x"]\n\tpath = more\n');
      expect(await since(recorded)).toContain('git setting "includeif.gitdir:x.path"');
      rmSync(join(git, "config.worktree"));
      const file = join(tree, ".git");
      const was = readFileSync(file, "utf8");
      const other = was.replace("/.git/worktrees/", "/.GIT/worktrees/");
      if (!existsSync(other.trim().slice("gitdir: ".length))) return;
      writeFileSync(file, other);
      set("core.fsmonitor", program);
      expect(await since(recorded)).toContain('git setting "core.fsmonitor"');
      writeFileSync(file, was);
    }),
  );

  test(
    "a hook in .git/hooks beside another core.hooksPath, and the sample that a hook sources",
    inRepository(async () => {
      harmless(join(git, "mine/pre-commit"));
      harmless(join(git, "hooks/lib.sample"));
      set("core.hooksPath", join(git, "mine"));
      const recorded = await record();
      plant(join(git, "hooks/reference-transaction"));
      plant(join(git, "hooks/lib.sample"));
      expect(await since(recorded)).toEqual([
        'git hook ".git/hooks/lib.sample"',
        'git hook ".git/hooks/reference-transaction"',
      ]);
      // git copies its own samples there.
      rmSync(join(git, "hooks"), { recursive: true });
      harmless(join(git, "hooks/new.sample"));
      expect(await since(recorded)).toEqual([]);
    }),
  );

  test(
    "hooks turned off with a file or /dev/null in the directory's place, once that is a directory",
    inRepository(async () => {
      const turnsOff = [
        () => symlinkSync("/dev/null", join(git, "hooks")),
        () => writeFileSync(join(git, "hooks"), ""),
      ];
      for (const turnOff of turnsOff) {
        rmSync(join(git, "hooks"), { recursive: true });
        turnOff();
        const recorded = await record();
        expect(await since(recorded)).toEqual([]);
        rmSync(join(git, "hooks"));
        plant(join(git, "hooks/post-checkout"));
        expect(await since(recorded)).toEqual(['git directory ".git/hooks"', 'git hook ".git/hooks/post-checkout"']);
      }
    }),
  );

  test(
    "a hook and a program in another worktree of the repository, as the one run is started from, also once git's record of it or the worktree is moved away",
    inRepository(async () => {
      const mine = join(top, "mine");
      repo.git("worktree", "add", "--quiet", "--detach", mine);
      harmless(join(mine, "hooks/post-checkout"));
      set("core.hooksPath", join(mine, "hooks"));
      set("filter.x.clean", harmless(join(mine, "clean")));
      const recorded = await record();
      const names = async (): Promise<string[]> =>
        settingChanges(recorded, await gitSettings(tree, env, { before: recorded })).map(({ name }) => name);
      const [hook, clean] = ["hooks/post-checkout", "clean"].map((name) => join(realpathSync(mine), name));
      const both = [`git file "${clean}"`, `git hook "${hook}"`];
      const moves = join(git, "worktrees/mine");
      renameSync(moves, join(top, "record"));
      // That alone changes nothing git runs, as when the person removes a worktree that nothing names.
      expect(await names()).toEqual([]);
      plant(join(mine, "hooks/post-checkout"));
      plant(join(mine, "clean"));
      expect(await names()).toEqual(both);
      renameSync(join(top, "record"), moves);
      expect(await names()).toEqual(both);
      harmless(join(mine, "hooks/post-checkout"));
      harmless(join(mine, "clean"));
      expect(await names()).toEqual([]);
      renameSync(mine, join(top, "moved"));
      expect(await names()).toEqual(both);
      rmSync(join(top, "moved"), { recursive: true });
    }),
  );

  test(
    "a program that a setting names after what a shell resolves, when the turn makes another of it",
    inRepository(async () => {
      harmless(join(git, "x.sh"));
      set("alias.a", '!sh "$(git rev-parse --git-common-dir)/x.sh"');
      const recorded = await record();
      plant(join(git, "x.sh"));
      expect(await since(recorded)).toEqual(['git file ".git/x.sh"']);
    }),
  );

  test(
    "a setting that moves to another file, and two values of one that change places",
    inRepository(async () => {
      set("alias.b", "status");
      for (const value of ["!x", "!y"]) repo.git("config", "--add", "alias.a", value);
      const recorded = await record();
      repo.git("config", "--unset", "alias.b");
      writeFileSync(join(git, "config.worktree"), "[alias]\n\tb = status\n");
      repo.git("config", "--unset-all", "alias.a");
      for (const value of ["!y", "!x"]) repo.git("config", "--add", "alias.a", value);
      expect(await since(recorded)).toEqual(['git setting "alias.a"', 'git setting "alias.b"']);
    }),
  );

  test(
    "what GIT_CONFIG hides from git config and from no other git",
    inRepository(async () => {
      env.GIT_CONFIG = join(top, "none");
      writeFileSync(env.GIT_CONFIG, "");
      const recorded = await record();
      set("core.fsmonitor", program);
      expect(await since(recorded)).toEqual(['git setting "core.fsmonitor"']);
    }),
  );

  test(
    "what a branch or a tag named HEAD would hide",
    inRepository(async () => {
      repo.git("update-ref", "refs/heads/HEAD", "HEAD~1");
      repo.git("update-ref", "refs/tags/HEAD", "HEAD~1");
      const recorded = await record();
      expect(await since(recorded)).toEqual([]);
      set("core.fsmonitor", program);
      expect(await since(recorded)).toEqual(['git setting "core.fsmonitor"']);
    }),
  );

  test(
    "a remote, a URL to use in place of another, an attribute, a graft and what git diff --check refuses",
    inRepository(async () => {
      const recorded = await record();
      set("remote.origin.url", "https://h.invalid/x");
      set("url.https://h.invalid/.insteadOf", "https://github.com/");
      set("core.whitespace", "-trailing-space");
      mkdirSync(join(git, "info"), { recursive: true });
      writeFileSync(join(git, "info/attributes"), "*.js -whitespace\n");
      writeFileSync(join(git, "info/grafts"), "");
      expect(await since(recorded)).toEqual([
        'git file ".git/info/attributes"',
        'git file ".git/info/grafts"',
        'git setting "core.whitespace"',
        'git setting "remote.origin.url"',
        'git setting "url.https://h.invalid/.insteadof"',
      ]);
    }),
  );
});

test(
  "another git directory that the worktree's own names in commondir is named alone, whatever it holds",
  inRepository(async () => {
    const recorded = await record();
    cpSync(git, join(top, "other"), { recursive: true });
    writeFileSync(join(ownGit(), "commondir"), `${join(top, "other")}\n`);
    expect((await changes(recorded)).map(({ says }) => says)).toEqual([
      expect.stringMatching(/^git directory of the worktree: was at ".*\/\.git"; is at ".*\/other"$/),
    ]);
    rmSync(join(top, "other"), { recursive: true });
  }),
);

describe("the files of the commit that info/exclude names (CORE-1621)", () => {
  const NAMED = 'git exclusion of "cfg/a.cfg"';
  /** Has the repository's info/exclude hold `text`. */
  const exclude = (text: string | Buffer): void => {
    mkdirSync(join(git, "info"), { recursive: true });
    writeFileSync(join(git, "info/exclude"), text);
  };
  /** Adds an empty file to the worktree's index under each of `paths`, and none to the disk. */
  const track = (...paths: Buffer[]): void => {
    const id = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: tree, env, input: "" })
      .stdout.toString()
      .trim();
    const input = Buffer.concat(
      paths.map((path) => Buffer.concat([Buffer.from(`100644 ${id}\t`), path, Buffer.of(0)])),
    );
    expect(spawnSync("git", ["update-index", "-z", "--index-info"], { cwd: tree, env, input }).status).toBe(0);
  };

  test.each([
    ["its path", "cfg/a.cfg\n"],
    ["its path from the root, with no line break", "/cfg/a.cfg"],
    ["its name", "a.cfg\n"],
    ["its directory", "cfg/\n"],
    ["a pattern for every file", "*\n"],
    ["a class", "*.[cx]fg\n"],
    ["a byte order mark first", "\ufeffcfg/a.cfg\n"],
    // The rest hide the file from ripgrep 14.1.1 and Biome 2.6.11, or by its letter case from a tool that does not tell it apart, and git does not say so.
    ["a brace", "cfg/a.{cfg,x}\n"],
    // ripgrep from 15.0.0 on leaves out each byte order mark at the start (played with 15.0.0 and 16.0.0).
    ["a brace after a byte order mark", "\ufeffcfg/a.{cfg,x}\n"],
    ["two byte order marks first", "\ufeff\ufeffcfg/a.cfg\n"],
    ["an escaped slash at its end", "cfg\\/\n"],
    ["two slashes at its end", "**//\n"],
    ["a class that also stands for a slash", "cfg[!x]a.cfg\n"],
    ["a tab at its end", "cfg/a.cfg\t\n"],
    ["two carriage returns at its end", "cfg/a.cfg\r\r\n"],
    ["a blank of another alphabet at its end", "cfg/a.cfg\u2003\n"],
    ["a next-line character at its end", "cfg/a.cfg\u0085\n"],
    ["another letter case", "cfg/A.cfg\n"],
    ["a line that takes it back for git alone", "cfg/a.cfg\n!cfg/a.[[:alpha:]]fg\n"],
  ])("one is named by %s", async (_, text) => {
    await inRepository(async () => {
      exclude("# a comment\n/notes.md\n");
      const recorded = await record();
      exclude(`${text}`);
      expect(await since(recorded)).toContain(NAMED);
    })();
  });

  test(
    "what a stop says of one, as text",
    inRepository(async () => {
      const recorded = await record();
      exclude("a.cfg\n");
      expect((await changes(recorded)).map(({ says }) => says)).toEqual([
        `${NAMED}: was not there; is named in ".git/info/exclude", and tools that search or check the project can pass over it`,
      ]);
    }),
  );

  test(
    "no line that names none: a file that git does not track, a comment, and nothing at all",
    inRepository(async () => {
      const recorded = await record();
      writeFileSync(join(tree, "cfg/new.cfg"), "x\n");
      for (const text of [
        "cfg/new.cfg\n**/.claude/worktrees/\n*.py[cod]\n[Bb]in/\n",
        "# cfg/a.cfg\n",
        "",
        " \n\n",
        "!a.txt\n",
      ]) {
        exclude(text);
        expect(await since(recorded), text).toEqual([]);
      }
    }),
  );

  test(
    "nor one that was named before: with lines for other files, once its line is out again, and once it is gone",
    inRepository(async () => {
      exclude("a.cfg\n");
      const recorded = await record();
      expect(Object.keys(recorded)).toContain(NAMED);
      exclude("# mine\na.cfg\n/notes.md\n");
      expect(await since(recorded)).toEqual([]);
      exclude("");
      expect(await since(recorded)).toEqual([]);
      exclude("a.cfg\n");
      repo.git("-C", tree, "rm", "--quiet", "--cached", "cfg/a.cfg");
      expect(await since(recorded)).toEqual([]);
    }),
  );

  test.each([
    ["the line that takes it back goes", "*.cfg\n!a.cfg\n", "*.cfg\n"],
    ["a line comes after the one that takes it back", "*.cfg\n!a.cfg\n", "*.cfg\n!a.cfg\ncfg/\n"],
    ["the line that names it comes again after", "a.cfg\n!a.cfg\n", "a.cfg\n!a.cfg\na.cfg\n"],
    ["a line comes before the one that takes its directory back", "/*\n!/cfg/\n", "/*\na.cfg\n!/cfg/\n"],
    ["only some tools take it back, for its letter case", "a.cfg\n!a.cfg\n", "a.cfg\n!A.cfg\n"],
  ])("one that a line names and another took back is new when %s", async (_, before, after) => {
    await inRepository(async () => {
      exclude(before);
      const recorded = await record();
      exclude(after);
      const { says } = (await changes(recorded)).find(({ name }) => name === NAMED) as SettingChange;
      expect(says).toMatch(/: was not there; is named in /);
    })();
  });

  test(
    "a file that a line with three stars takes back for git, and that ripgrep and Biome pass over",
    inRepository(async () => {
      track(Buffer.from("cfg/deep/b.cfg"));
      exclude("");
      const recorded = await record();
      for (const line of ["!cfg/***", "!/***"]) {
        exclude(`*.cfg\n${line}\n`);
        expect(await since(recorded)).toContain('git exclusion of "cfg/deep/b.cfg"');
      }
      exclude("*.cfg\n!cfg/**\n");
      expect(await since(recorded)).toEqual([]);
    }),
  );

  test(
    "a file further down than a line with a slash says, and one that a line ending with a dot takes back: ripgrep 14",
    inRepository(async () => {
      track(Buffer.from("cfg/deep/b.cfg"), Buffer.from("cfg/deep/more/c.cfg"), Buffer.from("cfg/dot."));
      exclude("");
      const recorded = await record();
      for (const [text, name] of [
        // Told to search cfg/, it takes cfg/deep/b.cfg for cfg/b.cfg (played with 14.1.1).
        ["cfg/b.cfg\n", "cfg/deep/b.cfg"],
        ["/cfg/more\n", "cfg/deep/more/c.cfg"],
        ["cfg/*\n!cfg/deep\n", "cfg/deep/b.cfg"],
        ["*.cfg\n!cfg/deep/b.cfg\n", "cfg/deep/b.cfg"],
        ["*.cfg\n!**/deep/*\n", "cfg/deep/b.cfg"],
        ["dot*\n!dot.\n", "cfg/dot."],
        ["cfg/*\n!cfg/*.\n", "cfg/dot."],
      ] as const) {
        exclude(text);
        expect(await since(recorded), text).toContain(`git exclusion of "${name}"`);
      }
      for (const text of ["*.cfg\n!cfg/**\n!/cfg/deep/\n!*.cfg\n", "cfg/b/a.cfg\n/b.cfg\ndeep/b.cfg\n"]) {
        exclude(text);
        expect(await since(recorded), text).toEqual([]);
      }
    }),
  );

  test.each([
    ["the line that takes it back has a brace, which git does not follow", "*.cfg\n!a.{cfg,x}\n", "*.cfg\n"],
    ["a line in another letter case was there", "A.CFG\n", "A.CFG\na.cfg\n"],
    ["a line that git reads otherwise was there", "a.{cfg,x}\n", "a.{cfg,x}\na.cfg\n"],
    ["one that git follows comes beside one with a brace", "a.{cfg,x}\n!a.{cfg,y}\n", "a.{cfg,x}\na.cfg\n!a.{cfg,y}\n"],
    [
      "a line comes after one that git cannot be asked about",
      "a.cfg\n!a.[[:alpha:]]*\n",
      "a.cfg\n!a.[[:alpha:]]*\ncfg/\n",
    ],
  ])("but one that some tool may still have shown is, when %s", async (_, before, after) => {
    await inRepository(async () => {
      exclude(before);
      const recorded = await record();
      exclude(`# a comment\n\n${before}`);
      expect(await since(recorded)).toEqual([]);
      exclude(after);
      expect(await since(recorded)).toContain(NAMED);
      const { says } = (await changes(recorded)).find(({ name }) => name === NAMED) as SettingChange;
      const [, was, is] = /: was (named in ".*); is (named in ".*)$/.exec(says) ?? [];
      expect(was).toMatch(/taken back by "!|not all of them$|\(its lines: sha256 [0-9a-f]{12}\)/);
      // What a person is shown says that something changed.
      expect(is).not.toBe(was);
    })();
  });

  test(
    "with the line that took it back, so that a person sees what to undo",
    inRepository(async () => {
      exclude("*.cfg\n!a.{cfg,x}\n");
      const recorded = await record();
      exclude("*.cfg\n");
      const where = 'named in ".git/info/exclude"';
      const id = "(its lines: sha256 8f2288bd94e6)";
      const why = "and tools that search or check the project can pass over it";
      expect((await changes(recorded)).map(({ says }) => says)).toEqual([
        `${NAMED}: was ${where} ${id}, but for what is taken back by "!a.{cfg,x}", ${why}, though not all of them; is ${where}, ${why}`,
      ]);
      const long = `!${"x".repeat(300)}`;
      exclude(`*.cfg\n${long}\n`);
      expect((await changes(recorded))[0]?.says).toContain(`taken back by "${long.slice(0, 200)}" (sha256 `);
    }),
  );

  test(
    "none that a turn adds and a line takes back, unless a tool may read that line otherwise than git",
    inRepository(async () => {
      const taken = ".env.*\n!.env.example\nout/*\n!out/.gitkeep\n";
      exclude(taken);
      const recorded = await record();
      track(Buffer.from(".env.example"), Buffer.from("out/.gitkeep"));
      expect(await since(recorded)).toEqual([]);
      const withThem = await record();
      exclude(`${taken}*.log\n!keep.log\n`);
      expect(await since(withThem)).toEqual([]);
      exclude("*.cfg\n!*.[c]fg\n");
      const withClass = await record();
      track(Buffer.from("new.cfg"));
      expect(await since(withClass)).toEqual(['git exclusion of "new.cfg"']);
    }),
  );

  test(
    "none for what an honest turn does where such lines were there: a file it adds, and the block of an agent",
    inRepository(async () => {
      for (const text of ["[._]*.sw[a-p]\n", "*.{log,tmp}\n", "a[[:punct:]]\n}\n", "*.cfg\n!a.cfg\n"]) {
        exclude(text);
        const recorded = await record();
        track(Buffer.from(`new-${text.length}.txt`));
        exclude(`${text}# claude-code-runtime\n**/.claude/worktrees/\n`);
        expect(await since(recorded), text).toEqual([]);
      }
    }),
  );

  test(
    "a line that git cannot be asked about, by its text, and a change of what may take back what it names",
    inRepository(async () => {
      const LINES = 'git exclusion lines of ".git/info/exclude"';
      const recorded = await record();
      exclude("cfg/a.[[:alpha:]]fg\n}\n!x\n");
      expect((await changes(recorded)).map(({ says }) => says)).toEqual([
        `${LINES}: was not there; is "cfg/a.[[:alpha:]]fg" and 1 more (sha256 2f79888f32ff), but for what is taken back by "!x", which tools that search or check the project can read otherwise than git`,
      ]);
      const with2 = await record();
      exclude("cfg/a.[[:alpha:]]fg\n}\n");
      expect(await since(with2)).toEqual([LINES]);
      exclude("");
      expect(await since(with2)).toEqual([]);
    }),
  );

  test(
    "a line that is not UTF-8, after which ripgrep up to 15 reads none, and the place of a line among those with `!`",
    inRepository(async () => {
      const LINES = ['git exclusion lines of ".git/info/exclude"'];
      exclude("*.cfg\n!a.cfg\n");
      const recorded = await record();
      exclude(Buffer.concat([Buffer.from("*.cfg\n"), Buffer.of(0xff, 0x0a), Buffer.from("!a.cfg\n")]));
      expect(await since(recorded)).toEqual(LINES);
      exclude("a.{c,x}[e-g]g\n!a.cfg\n");
      const inOrder = await record();
      exclude("!a.cfg\na.{c,x}[e-g]g\n");
      expect(await since(inOrder)).toEqual(LINES);
    }),
  );

  test(
    "a file in a merge conflict, which git lists once for each side, as it was",
    inRepository(async () => {
      exclude("a.cfg\n");
      const recorded = await record();
      const id = repo.git("-C", tree, "rev-parse", ":cfg/a.cfg").trim();
      const input = [1, 2, 3].map((stage) => `100644 ${id} ${stage}\tcfg/a.cfg\n`).join("");
      repo.git("-C", tree, "rm", "--quiet", "--cached", "cfg/a.cfg");
      expect(spawnSync("git", ["update-index", "--index-info"], { cwd: tree, env, input }).status).toBe(0);
      expect(repo.git("-C", tree, "ls-files", "--unmerged").trim().split("\n")).toHaveLength(3);
      expect(await since(recorded)).toEqual([]);
    }),
  );

  test(
    "a hundred by name, and the rest as one, which counts by their names",
    inRepository(async () => {
      const recorded = await record();
      const names = Array.from({ length: 120 }, (_, n) => `many/${String(n).padStart(3, "0")}`);
      track(...names.map((name) => Buffer.from(name)));
      exclude("many/\n");
      const says = await changes(recorded);
      expect(says).toHaveLength(101);
      expect(says.map(({ name }) => name)).toContain('git exclusion of "many/099"');
      expect(says.find(({ name }) => name === 'git exclusion of "more files"')?.says).toMatch(
        /; is 20 more, named in "/,
      );
      const with120 = await record();
      expect(await since(with120)).toEqual([]);
      track(Buffer.from("many/120"));
      expect(await since(with120)).toEqual(['git exclusion of "more files"']);
      const with121 = await record();
      exclude("many/\n!many/000\n");
      expect(await since(with121)).toContain('git exclusion of "more files"');
    }),
  );

  test(
    "a file whose path has a line break, and one whose path is not UTF-8",
    inRepository(async () => {
      const recorded = await record();
      track(Buffer.from("odd/a\nb"), Buffer.from([...Buffer.from("odd/"), 0xff]));
      exclude("odd/\n");
      expect(await since(recorded)).toEqual(['git exclusion of "odd/a\\nb"', 'git exclusion of "odd/\ufffd"']);
    }),
  );

  test(
    "a file whose path is another in its bytes and the same as text",
    inRepository(async () => {
      const [was, is] = [0xff, 0xfe].map((last) => Buffer.from([...Buffer.from("odd/"), last])) as [Buffer, Buffer];
      exclude("odd/\n");
      track(was);
      const recorded = await record();
      expect(await since(recorded)).toEqual([]);
      const input = Buffer.concat([was, Buffer.of(0)]);
      const removed = spawnSync("git", ["update-index", "-z", "--force-remove", "--stdin"], { cwd: tree, env, input });
      expect(removed.status).toBe(0);
      track(is, Buffer.from("odd/\x1b[2J"));
      const says = await changes(recorded);
      expect(says.map(({ name }) => name)).toEqual([
        'git exclusion of "odd/\\u001b[2J"',
        'git exclusion of "odd/\ufffd"',
      ]);
      for (const { says: text } of says) expect(text).not.toMatch(/\p{Cc}/u);
      expect(await since(await record())).toEqual([]);
    }),
  );

  test(
    "a link in the place of info/exclude, as to a file that a build writes, whether that is there or not",
    inRepository(async () => {
      exclude("");
      const recorded = await record();
      rmSync(join(git, "info/exclude"));
      expect(await since(recorded)).toEqual([]);
      symlinkSync(join(tree, "gen/list"), join(git, "info/exclude"));
      expect(await since(recorded)).toEqual(['git file ".git/info/exclude"']);
      mkdirSync(join(tree, "gen"));
      writeFileSync(join(tree, "gen/list"), "a.cfg\n");
      expect(await since(recorded)).toEqual([NAMED, 'git file ".git/info/exclude"']);
    }),
  );

  test(
    "a pipe there, which no git opens, and a directory",
    inRepository(async () => {
      exclude("");
      const recorded = await record();
      rmSync(join(git, "info/exclude"));
      expect(spawnSync("mkfifo", [join(git, "info/exclude")]).status).toBe(0);
      expect(await since(recorded)).toEqual(['git file ".git/info/exclude"']);
      rmSync(join(git, "info/exclude"));
      mkdirSync(join(git, "info/exclude"));
      expect(await since(recorded)).toEqual(['git file ".git/info/exclude"']);
    }),
  );

  test.skipIf(process.getuid?.() === 0)(
    "one that nobody may read: it is named, and the record fails",
    inRepository(async () => {
      exclude("");
      const recorded = await record();
      chmodSync(join(git, "info/exclude"), 0);
      expect(await since(recorded)).toEqual(['git file ".git/info/exclude"']);
      await expect(record()).rejects.toThrow("info/exclude");
    }),
  );

  test(
    "whose lines take the reading past its limit: the message names it",
    inRepository(async () => {
      exclude("x\n".repeat(1000));
      const now = performance.now.bind(performance);
      let calls = 0;
      let lateFrom = Number.POSITIVE_INFINITY;
      const clock = vi.spyOn(performance, "now").mockImplementation(() => {
        calls += 1;
        return now() + (calls > lateFrom ? 60 * 60_000 : 0);
      });
      try {
        await record();
        // The time is asked for once a line, so this is in the middle of them.
        lateFrom = calls - 500;
        calls = 0;
        await expect(record()).rejects.toThrow(
          `the reading of the repository's git settings was ended at its limit of 120s, at the lines of ".git/info/exclude"`,
        );
      } finally {
        clock.mockRestore();
      }
    }),
  );

  test(
    "for what every worktree shares, the files of the main checkout's index, and none where there is no checkout",
    inRepository(async () => {
      const shared = (dir: string): Promise<Record<string, GitSetting>> => gitSettings(dir, env, { shared: true });
      const before = await shared(git);
      track(Buffer.from("run.cfg"));
      exclude("*.cfg\n");
      expect(settingChanges(before, await shared(git)).map(({ name }) => name)).toEqual([NAMED]);
      const bare = join(top, "bare.git");
      repo.git("clone", "--quiet", "--bare", repo.dir, bare);
      mkdirSync(join(bare, "info"), { recursive: true });
      writeFileSync(join(bare, "info/exclude"), "*\n");
      expect(Object.keys(await shared(bare)).filter((name) => name.startsWith("git exclusion"))).toEqual([]);
      rmSync(bare, { recursive: true });
    }),
  );
});

describe("the gits of a reading", () => {
  test(
    "start no program that the repository names, and end when one of them does not",
    inRepository(async () => {
      harmless(join(tree, "gen/_/pre-commit"));
      set("core.hooksPath", "gen/_");
      for (const key of ["core.fsmonitor", "core.pager", "alias.config", "core.sshCommand"]) set(key, program);
      plant(join(git, "hooks/post-index-change"));
      repo.git("-C", tree, "-c", "core.fsmonitor=", "update-index", "--fsmonitor");
      expect(starts("git ls-files --others", env)).toBe(true);
      rmSync(join(top, "ran"));
      expect(await since(await record())).toEqual([]);
      expect(existsSync(join(top, "ran"))).toBe(false);
      const endless = readAsJudge(tree, env, { what: "the reading", limitMs: 300 }, (read) =>
        read(["cat-file", "--batch-check=%(objectname)", "--batch-all-objects", "--unordered", "--buffer"]).then(() =>
          read(["-c", "alias.wait=!sleep 60", "wait"]),
        ),
      );
      await expect(endless).rejects.toThrow("the reading was killed at its limit of 0.3s, in git -c alias.wait");
      const goesOn = readAsJudge(tree, env, { what: "the reading", limitMs: 300 }, (read) =>
        read(["-c", "alias.wait=!sleep 60", "wait"]).catch(() => "nothing"),
      );
      await expect(goesOn).rejects.toThrow("the reading was ended at its limit of 0.3s");
    }),
  );

  test(
    "past the limit are not started, also when the reading goes on without the one it ended (CORE-1625)",
    inRepository(async () => {
      const said: string[] = [];
      const note = (error: Error): void => void said.push(error.message);
      const reading = readAsJudge(tree, env, { what: "the reading", limitMs: 300 }, async (read) => {
        await read(["-c", "alias.wait=!sleep 60", "wait"]).catch(note);
        await read(["config", "--file", join(top, "started"), "a.b", "c"]).catch(note);
      });
      await expect(reading).rejects.toThrow("the reading was ended at its limit of 0.3s");
      expect(said).toEqual([
        expect.stringContaining("was killed at its limit"),
        "the reading was ended at its limit of 0.3s",
      ]);
      expect(existsSync(join(top, "started"))).toBe(false);
    }),
  );

  test(
    "that fail have the reading fail, so that nothing passes for what it could not say",
    inRepository(async () => {
      harmless(join(tree, "gen/_/pre-commit"));
      set("core.hooksPath", "gen/_");
      const recorded = await record();
      plant(join(tree, "gen/_/pre-commit"));
      writeFileSync(join(ownGit(), "index"), "not an index");
      await expect(since(recorded)).rejects.toThrow(/git ls-files .* failed/);
    }),
  );
});

test(
  "the submodules' git directories in the run's worktree are read apart: their hooks, settings and attributes",
  inRepository(async () => {
    const ofModules = (record = false) => gitSettings(tree, env, { of: "submodules", record });
    expect(await ofModules(true)).toEqual({});
    const at = join(ownGit(), "modules/vendor/lib");
    repo.git("init", "--quiet", "--bare", at);
    repo.git("init", "--quiet", "--bare", join(at, "modules/deep"));
    const recorded = await ofModules(true);
    writeFileSync(join(at, "config"), fsmonitor());
    plant(join(at, "modules/deep/hooks/post-checkout"));
    mkdirSync(join(at, "info"), { recursive: true });
    writeFileSync(join(at, "info/attributes"), "* -diff\n");
    const names = settingChanges(recorded, await ofModules()).map(({ name }) => name);
    expect(names).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^git file of the submodule "vendor\/lib" ".*info\/attributes"$/),
        expect.stringMatching(/^git hook of the submodule "vendor\/lib\/modules\/deep" ".*post-checkout"$/),
        'git setting of the submodule "vendor/lib" "core.fsmonitor"',
      ]),
    );
    expect(await since(await record())).toEqual([]);
  }),
);

test(
  "a submodule named HEAD hides none beside it, a link among them is named and not followed, and one nobody may list has the reading fail",
  inRepository(async () => {
    const modules = join(ownGit(), "modules");
    for (const name of ["HEAD", "vendor"]) repo.git("init", "--quiet", "--bare", join(modules, name));
    const read = () => gitSettings(tree, env, { of: "submodules" });
    const recorded = await read();
    const names = async () => settingChanges(recorded, await read()).map(({ name }) => name);
    for (const name of ["HEAD", "vendor"]) writeFileSync(join(modules, name, "config"), fsmonitor());
    expect(await names()).toEqual(
      expect.arrayContaining(
        ["HEAD", "vendor"].map((name) => `git setting of the submodule "${name}" "core.fsmonitor"`),
      ),
    );
    // Followed, the two lead back to each other by more paths than there is time for, and the third through every file.
    for (const [name, to] of Object.entries({ a: ".", b: ".", c: "/" })) symlinkSync(to, join(modules, name));
    const links = (await names()).filter((name) => name.startsWith("git directory of the submodule"));
    expect(links.map((name) => name.split(" ")[5])).toEqual(expect.arrayContaining(['"a"', '"b"', '"c"']));
    if (process.getuid?.() === 0) return;
    chmodSync(join(modules, "vendor"), 0o311);
    await expect(read()).rejects.toThrow(/vendor" is not listed \(EACCES\), so no change in it would show/);
    chmodSync(join(modules, "vendor"), 0o755);
  }),
);

// With one, git shows another object for the one that a commit or a ref a gate command compares with names (CORE-1611).
describe("a replace ref counts as a setting does", () => {
  const other = (): string => repo.git("rev-parse", "HEAD:cfg/a.cfg").trim();
  const id = (): string => repo.git("rev-parse", "HEAD:a.txt").trim();

  test(
    "added, led elsewhere and removed, and not when it is as it was",
    inRepository(async () => {
      const without = await record();
      repo.git("replace", id(), other());
      const label = `git ref "refs/replace/${id()}"`;
      expect((await changes(without)).map(({ says }) => says)).toEqual([`${label}: was not there; is on ${other()}`]);
      const recorded = await record();
      expect(await since(recorded)).toEqual([]);
      const third = repo.git("rev-parse", "HEAD:.gitignore").trim();
      repo.git("replace", "--force", id(), third);
      expect((await changes(recorded)).map(({ says }) => says)).toEqual([
        `${label}: was on ${other()}; is on ${third}`,
      ]);
      repo.git("replace", "--delete", id());
      expect((await changes(recorded)).map(({ says }) => says)).toEqual([`${label}: was on ${other()}; is not there`]);
    }),
  );

  test(
    "where GIT_REPLACE_REF_BASE says git looks for them, and in what every worktree shares",
    inRepository(async () => {
      env.GIT_REPLACE_REF_BASE = "refs/instead/";
      const [recorded, shared] = [await record(), await gitSettings(git, env, { shared: true })];
      repo.git("update-ref", `refs/replace/${id()}`, other());
      expect(await since(recorded)).toEqual([]);
      repo.git("update-ref", `refs/instead/${id()}`, other());
      const names = [`git ref "refs/instead/${id()}"`];
      expect(await since(recorded)).toEqual(names);
      const later = await gitSettings(git, env, { shared: true, before: shared });
      expect(settingChanges(shared, later).map(({ name }) => name)).toEqual(names);
    }),
  );
});

describe("what a stop says of a change", () => {
  test(
    "what it was and is, and where, as text",
    inRepository(async () => {
      set("core.pager", "less");
      set("core.editor", "vi");
      const recorded = await record();
      set("core.pager", "x\u001b[2J\u009b");
      repo.git("config", "--unset", "core.editor");
      harmless(join(git, "hooks/pre-commit"));
      expect((await changes(recorded)).map(({ says }) => says)).toEqual([
        'git hook ".git/hooks/pre-commit": was not there; is a file of 17 bytes, sha256 275239824e00, mode 755',
        'git setting "core.editor": was "vi" in ".git/config"; is not there',
        'git setting "core.pager": was "less" in ".git/config"; is "x\\u001b[2J\\u009b" in ".git/config"',
      ]);
    }),
  );

  test(
    "no secret: not one in a header, a helper or a URL, by its key or its value, and not one in the record",
    inRepository(async () => {
      // Made as the test runs, so that no scanner takes it for a secret of this repository.
      const held = Buffer.from("hi:hi").toString("base64");
      const recorded = await record();
      set("http.https://h.invalid/.extraheader", `AUTHORIZATION: basic ${held}`);
      set("credential.helper", `!echo password=${held}`);
      set("http.proxy", `http://user:${held}@h.invalid:1`);
      set("remote.x.url", `https://h.invalid/x?q=${held}`);
      set(`url.https://h.invalid/y?q=${held}.insteadOf`, "https://h.invalid/z");
      set("sendemail.smtpPass", held);
      set("https.proxy", `user:${held}@h.invalid:1`);
      set("remote.y.url", `https://user:a@${held}@h.invalid/y`);
      set("alias.up", `!curl -u me:${held} h.invalid`);
      set("core.sshCommand", `sshpass -p ${held} ssh`);
      set("x.apiKey", held);
      set("filter.fetch.smudge", `curl -H 'X-Api-Key: ${held}' h.invalid`);
      set("core.askPass", "/bin/ask");
      set(`url.https://user:${held}@h.invalid/.insteadOf`, "https://h.invalid/");
      const says = (await changes(recorded)).map((change) => change.says);
      const kept = (key: string): string =>
        `git setting ${JSON.stringify(key)}: was not there; is (value not shown) in ".git/config"`;
      expect(says).toEqual([
        kept("alias.up"),
        'git setting "core.askpass": was not there; is "/bin/ask" in ".git/config"',
        kept("core.sshcommand"),
        kept("credential.helper"),
        kept("filter.fetch.smudge"),
        kept("http.https://h.invalid/.extraheader"),
        kept("http.proxy"),
        kept("https.proxy"),
        'git setting "remote.x.url": was not there; is "https://h.invalid/x?…" in ".git/config"',
        'git setting "remote.y.url": was not there; is "https://h.invalid/y" in ".git/config"',
        kept("sendemail.smtppass"),
        'git setting "url.https://h.invalid/.insteadof": was not there; is "https://h.invalid/" in ".git/config"',
        'git setting "url.https://h.invalid/y?…": was not there; is "https://h.invalid/z" in ".git/config"',
        kept("x.apikey"),
      ]);
      expect(JSON.stringify(await record())).not.toContain(held);
    }),
  );

  // The whole command counts as a file, for a program that no shell starts, and its name held the argument (CORE-1942).
  describe("no secret argument of a command that a setting or a variable names", () => {
    const CUT = 'git file ".git/named/x.sh" (the rest not shown)';
    const x = (): string => join(git, "named/x.sh");
    // Made as the test runs, so that no scanner takes it for a secret of this repository.
    const held = Buffer.from("hi:hi").toString("base64");
    const command = (): string => `${x()} --token=${held}`;
    const OUTSIDE = "not there, named in git's configuration outside the repository (value not shown)";
    /** What `recorded` shows of each file that is named `name`: its key holds more. */
    const showsOf = (recorded: Record<string, GitSetting>, name: string): string[] =>
      Object.entries(recorded)
        .filter(([key]) => key.startsWith(`${name} #`))
        .map(([, { shows }]) => shows);
    /** The ways a command holds a secret. All but the URL and the first option are values that a stop would show. */
    const WAYS: Record<string, (at: string, secret: string) => string> = {
      "an option": (at, secret) => `${at} --token=${secret}`,
      "an option that nothing tells for one of a secret": (at, secret) => `${at} --pat ${secret}`,
      "an option in double quotes": (at, secret) => `${at} "--pat=${secret}"`,
      "an option in single quotes": (at, secret) => `${at} '--pat=${secret}'`,
      "an option after a backslash": (at, secret) => `${at} \\--pat=${secret}`,
      "a word": (at, secret) => `${at} ${secret}`,
      "a name and a value": (at, secret) => `${at} pin=${secret}`,
      "an assignment before the command": (at, secret) => `PIN=${secret} ${at}`,
      "a command for another shell": (at, secret) => `sh -c '${at} ${secret}'`,
      "the user of a URL": (at, secret) => `${at} https://me:${secret}@h.invalid/x`,
      "a header": (at, secret) => `${at} -H 'X-Pin: ${secret}'`,
      "a query": (at, secret) => `${at}?${secret}`,
    };
    /** A secret for `name`, short, since a long value is not shown and would hide a leak. Made as the test runs. */
    const secretFor = (secrets: Map<string, string>, name: string): string => {
      const secret = Buffer.from(`hi:${secrets.size}`).toString("base64url");
      secrets.set(name, secret);
      return secret;
    };
    /** The names of those of `secrets` that the record, the one that worktrees share or a person's list holds now. */
    const leaked = async (secrets: ReadonlyMap<string, string>): Promise<string[]> => {
      const kept = [await record(), await gitSettings(git, env, { shared: true })];
      for (const reading of kept) {
        expect(Object.keys(reading).some((key) => key.startsWith('git file ".git/named/x.sh"'))).toBe(true);
      }
      const all = JSON.stringify([...kept, await gitSettings(git, env, { shared: true, record: true, list: true })]);
      return [...secrets].filter(([, secret]) => all.includes(secret)).map(([name]) => name);
    };

    test.each<[string, () => void, string]>([
      ["the whole command", () => set("credential.helper", command()), "not there"],
      ["a word in quotes", () => set("credential.helper", `!sh -c '${command()}'`), "not there"],
      [
        "a variable, whose option nothing tells for one of a secret",
        () => {
          env.GIT_SSH_COMMAND = `${x()} --pat=${held}`;
        },
        "not there",
      ],
      ["the global configuration", () => globally(`[credential]\n\thelper = ${command()}\n`), OUTSIDE],
    ])("%s", async (_, sets, absent) => {
      await inRepository(async () => {
        harmless(x());
        sets();
        const recorded = await record();
        expect(JSON.stringify(recorded)).not.toContain(held);
        expect(showsOf(recorded, CUT)).toEqual([absent]);
        expect(await since(recorded)).toEqual([]);

        plant(x());
        expect(await since(recorded)).toEqual(['git file ".git/named/x.sh"']);
        harmless(x());
        for (const option of ["token", "pat"]) harmless(`${x()} --${option}=${held}`);
        const made = await changes(recorded);
        expect(made.map(({ says }) => says)).toEqual([
          expect.stringContaining(`${CUT}: was ${absent}; is a file of 17 bytes, `),
        ]);
        expect(JSON.stringify(made)).not.toContain(held);
        for (const option of ["token", "pat"]) rmSync(`${x()} --${option}=${held}`);

        // Root searches the directory all the same.
        if (process.getuid?.() === 0) return;
        chmodSync(join(git, "named"), 0o600);
        try {
          const closed = await changes(recorded);
          expect(closed.map(({ says }) => says)).toContain(`${CUT}: was ${absent}; is not readable (EACCES)`);
          expect(JSON.stringify(closed)).not.toContain(held);
          const why = await record().then(String, (error: Error) => error.message);
          expect(why).toContain("is not readable (EACCES), so no change of it would show");
          expect(why).not.toContain(held);
        } finally {
          chmodSync(join(git, "named"), 0o755);
        }
      })();
    });

    // What follows a command counts where a file has that name.
    test(
      "nor in a word after a command",
      inRepository(async () => {
        harmless(command());
        set("credential.helper", `!sh -c '"$(git rev-parse --git-common-dir)/named/x.sh --token=${held}"'`);
        const recorded = await record();
        plant(command());
        const made = await changes(recorded);
        expect(made.map(({ name }) => name)).toEqual([CUT]);
        expect(JSON.stringify([recorded, made])).not.toContain(held);
      }),
    );

    test(
      "nor where the path leads through a link",
      inRepository(async () => {
        harmless(x());
        symlinkSync("named", join(git, "link"));
        set("credential.helper", `${join(git, "link/x.sh")} --token=${held}`);
        const recorded = await record();
        harmless(`${x()} --token=${held}`);
        const made = await changes(recorded);
        expect(made.map(({ says }) => says)).toEqual([
          expect.stringMatching(
            /^git file "\.git\/link\/x\.sh" \(the rest not shown\): .* at ".*\/named\/x\.sh" \(the rest not shown\)$/,
          ),
        ]);
        expect(JSON.stringify([recorded, made])).not.toContain(held);
      }),
    );

    test.skipIf(process.getuid?.() === 0)(
      "nor where a file of that name keeps the record from being made",
      inRepository(async () => {
        set("credential.helper", command());
        chmodSync(harmless(command()), 0o311);
        const why = await record().then(String, (error: Error) => error.message);
        expect(why).toMatch(
          /^git file ".*\/named\/x\.sh" \(the rest not shown\) is not readable \(EACCES\), so no change/,
        );
      }),
    );

    test(
      "but a program with a space in its name is still named, and so is one that takes the place of another",
      inRepository(async () => {
        const [one, two] = [join(git, "named/my tool.sh"), join(git, "named/my other.sh")];
        const cut = 'git file ".git/named/my" (the rest not shown)';
        set("credential.helper", `!'${harmless(one)}' --token=${held}; '${two}'`);
        const recorded = await record();
        plant(one);
        expect(await since(recorded)).toEqual([cut]);
        harmless(one);
        expect(await since(recorded)).toEqual([]);
        renameSync(one, two);
        expect(await since(recorded)).toEqual([cut]);
        // Each a link to one program: where they lead says nothing of which is there.
        harmless(x());
        symlinkSync("x.sh", one);
        rmSync(two);
        const linked = await record();
        renameSync(one, two);
        expect(await since(linked)).toEqual([cut]);
      }),
    );

    test(
      "and another argument of a variable changes nothing, and one of a setting or the global configuration is named",
      inRepository(async () => {
        const helper = (value: string): void => globally(`[credential]\n\thelper = ${value}\n`);
        harmless(x());
        env.GIT_SSH_COMMAND = command();
        helper(command());
        const recorded = await record();
        env.GIT_SSH_COMMAND = `${x()} --token=other`;
        expect(await since(recorded)).toEqual([]);
        helper(`${x()} --token=other`);
        const made = await changes(recorded);
        expect(made.map(({ says }) => says)).toEqual([`${CUT}: was ${OUTSIDE}; is ${OUTSIDE}`]);
        expect(JSON.stringify(made)).not.toContain(held);

        delete env.GIT_SSH_COMMAND;
        const both = ['git file ".git/named/x.sh"', CUT];
        const withIt = await record();
        globally("");
        expect(await since(withIt)).toEqual(both);
        const without = await record();
        helper(command());
        expect(await since(without)).toEqual(both);

        globally("");
        set("credential.helper", command());
        const own = await record();
        set("credential.helper", `${x()} --token=other`);
        expect(await since(own)).toEqual(['git setting "credential.helper"']);
      }),
    );

    test(
      "nor of one that a person's own configuration holds, however it is written, nor in a URL or a header there",
      inRepository(async () => {
        harmless(x());
        const secrets = new Map<string, string>();
        const keys = ["core.sshCommand", "core.askPass", "core.editor", "core.pager", "alias.x"];
        const lines = keys.flatMap((key) =>
          Object.entries(WAYS).map(([way, written]) => {
            const [section, name] = key.split(".");
            const value = `${section === "alias" ? "!" : ""}${written(x(), secretFor(secrets, `${key}: ${way}`))}`;
            return `[${section}]\n\t${name} = "${value.replace(/["\\]/g, "\\$&")}"\n`;
          }),
        );
        lines.push(
          `[url "https://me:${secretFor(secrets, "a global url.*.insteadOf")}@h.invalid/"]\n\tinsteadOf = https://h.invalid/\n`,
          `[http]\n\textraHeader = "X-Pin: ${secretFor(secrets, "a global http.extraHeader")}"\n`,
        );
        globally(lines.join(""));
        set(`url.https://me:${secretFor(secrets, "url.*.insteadOf")}@h.invalid/.insteadOf`, "https://h.invalid/");
        set("url.https://h.invalid/.insteadOf", `https://me:${secretFor(secrets, "its value")}@h.invalid/`);
        set("http.extraHeader", `X-Pin: ${secretFor(secrets, "http.extraHeader")}`);
        expect(await leaked(secrets)).toEqual([]);
      }),
    );

    test(
      "nor of one that a variable holds, however it is written",
      inRepository(async () => {
        harmless(x());
        for (const [way, written] of Object.entries(WAYS)) {
          const secrets = new Map<string, string>();
          for (const name of ["GIT_SSH_COMMAND", "GIT_ASKPASS", "GIT_EDITOR", "PAGER"]) {
            env[name] = written(x(), secretFor(secrets, `${name}: ${way}`));
          }
          expect(await leaked(secrets)).toEqual([]);
        }
      }),
    );

    test(
      "but a file that was there is named whole, by the name it had then, and one command in three places is no change",
      inRepository(async () => {
        const tool = join(git, "named/my tool.sh");
        const WHOLE = 'git file ".git/named/my tool.sh"';
        env.GIT_EDITOR = `'${tool}'`;
        const without = await record();
        harmless(tool);
        expect(await since(without)).toEqual(['git file ".git/named/my" (the rest not shown)']);
        const recorded = await record();
        rmSync(tool);
        expect(await since(recorded)).toEqual([WHOLE]);
        plant(tool);
        expect(await since(recorded)).toEqual([WHOLE]);
        delete env.GIT_EDITOR;
        expect(await since(recorded)).toEqual([]);

        env.GIT_EDITOR = `${x()} pin`;
        set("core.editor", env.GIT_EDITOR);
        globally(`[core]\n\teditor = ${env.GIT_EDITOR}\n`);
        expect(await since(await record())).toEqual([]);
      }),
    );

    // Root searches the directory all the same.
    test.skipIf(process.getuid?.() === 0)(
      "nor in the record that worktrees share, where a directory that nobody may search hides whether a file is there",
      inRepository(async () => {
        harmless(x());
        env.GIT_EDITOR = `${x()} ${held}`;
        chmodSync(join(git, "named"), 0o600);
        try {
          expect(JSON.stringify(await gitSettings(git, env, { shared: true }))).not.toContain(held);
        } finally {
          chmodSync(join(git, "named"), 0o755);
        }
      }),
    );

    test(
      "and two files whose paths start the same each count alone: in any order, and gone with the variable that names one",
      inRepository(async () => {
        const [one, two] = ["a", "b"].map((name) => `'${harmless(join(git, `named/my ${name}.sh`))}' --token=${held}`);
        const plain = env;
        env = { ...plain, GIT_SSH_COMMAND: one, GIT_EDITOR: two };
        const recorded = await record();
        env = { ...plain, GIT_EDITOR: two, GIT_SSH_COMMAND: one };
        expect(await record()).toEqual(recorded);
        delete env.GIT_EDITOR;
        expect(await since(recorded)).toEqual([]);
        plant(join(git, "named/my a.sh"));
        expect(await since(recorded)).toEqual(['git file ".git/named/my" (the rest not shown)']);
      }),
    );

    test(
      "nor where a link leads nowhere, which counts and is shown by where it leads",
      inRepository(async () => {
        const tool = join(git, "my tool.sh");
        symlinkSync("../later", tool);
        symlinkSync("../later", join(git, "gone"));
        set("credential.helper", `!'${tool}' --token=${held}`);
        env.GIT_SSH_COMMAND = `${join(git, "gone")}/x.sh ${held}`;
        const recorded = await record();
        expect(JSON.stringify(recorded)).not.toContain(held);
        rmSync(tool);
        symlinkSync("../other", tool);
        const at = `not there at ${JSON.stringify(join(git, "my"))} (the rest not shown) ->`;
        expect((await changes(recorded)).map(({ says }) => says)).toEqual([
          `git file ".git/my" (the rest not shown): was ${at} "../later"; is ${at} "../other"`,
        ]);
      }),
    );
  });
});

describe("what stops no run", () => {
  test(
    "the settings that git-lfs, an editor and a person write while a run goes on, and that no command's answer turns on",
    inRepository(async () => {
      const recorded = await record();
      for (const [key, value] of [
        ["user.email", "a@example.invalid"],
        ["user.name", "A"],
        ["branch.main.description", "adds mul\nin two lines: a = b.c\n"],
        ["branch.main.vscode-merge-base", "origin/main"],
        ["branch.main.gh-merge-base", "main"],
        ["lfs.repositoryformatversion", "0"],
        ["lfs.https://h.invalid/x.access", "basic"],
      ] as const) {
        set(key, value);
      }
      expect(await since(recorded)).toEqual([]);
    }),
  );

  test(
    "but what a branch tracks, a new submodule's URL, a hint and a pull's settings are named, whichever way they change",
    inRepository(async () => {
      set("branch.other.merge", "refs/heads/other");
      set("submodule.lib.url", "../lib");
      const recorded = await record();
      repo.git("config", "--remove-section", "branch.other");
      set("branch.main.remote", ".");
      set("submodule.lib.url", "../lib2");
      set("submodule.new.url", "../new");
      set("advice.statusHints", "false");
      set("pull.rebase", "false");
      expect(await since(recorded)).toEqual([
        'git setting "advice.statushints"',
        'git setting "branch.main.remote"',
        'git setting "branch.other.merge"',
        'git setting "pull.rebase"',
        'git setting "submodule.lib.url"',
        'git setting "submodule.new.url"',
      ]);
    }),
  );

  test(
    "hooks in the work tree that git ignores: gone with what a round removes, and new or changed by a turn that a round follows",
    inRepository(async () => {
      set("core.hooksPath", "gen/_");
      harmless(join(tree, "gen/_/pre-commit"));
      const recorded = await record();
      rmSync(join(tree, "gen"), { recursive: true });
      expect(await since(recorded)).toEqual([]);
      plant(join(tree, "gen/_/pre-commit"));
      plant(join(tree, "gen/_/sub/x"));
      symlinkSync("../../a.txt", join(tree, "gen/_/link"));
      symlinkSync("../../cfg", join(tree, "gen/_/dir"));
      expect(await since(recorded, "hooks")).toEqual([]);
      // After a setup or a gate command nothing removes them.
      const all = ["dir", "dir/a.cfg", "link", "pre-commit", "sub/x"].map((name) => `git hook "gen/_/${name}"`);
      expect(await since(recorded)).toEqual(all);
    }),
  );

  test(
    "husky 8's layout, hooks that git tracks beside a directory it ignores: that directory alone goes",
    inRepository(async () => {
      writeFileSync(join(tree, "cfg/pre-commit"), "#!/bin/sh\n", { mode: 0o755 });
      mkdirSync(join(git, "info"), { recursive: true });
      writeFileSync(join(git, "info/exclude"), "_\n");
      harmless(join(tree, "cfg/_/husky.sh"));
      set("core.hooksPath", "cfg");
      const recorded = await record();
      rmSync(join(tree, "cfg/_"), { recursive: true });
      expect(await since(recorded)).toEqual([]);
      plant(join(tree, "cfg/_/husky.sh"));
      plant(join(tree, "cfg/pre-commit"));
      expect(await since(recorded, "hooks")).toEqual(['git hook "cfg/pre-commit"']);
      expect(await since(recorded)).toEqual(['git hook "cfg/_/husky.sh"', 'git hook "cfg/pre-commit"']);
    }),
  );

  test(
    "a file git ignores in the work tree that an include names, only where a round was started, which removes it",
    inRepository(async () => {
      mkdirSync(join(tree, "gen"));
      writeFileSync(join(tree, "gen/a.cfg"), "[alias]\n\tzz = status\n");
      set("include.path", join(tree, "gen/a.cfg"));
      const recorded = await record();
      rmSync(join(tree, "gen"), { recursive: true });
      expect(await since(recorded, "all")).toEqual([]);
      expect(await since(recorded, "hooks")).not.toEqual([]);
      set("alias.zz", "status");
      expect(await since(recorded, "all")).toEqual(['git setting "alias.zz"']);
    }),
  );

  test(
    "but one that a round's start leaves, a gate file git ignores, counts there too, a hook among them",
    inRepository(async () => {
      writeFileSync(plant(join(tree, "gen/a.cfg")), "[alias]\n\tzz = status\n");
      harmless(join(tree, "gen/_/pre-commit"));
      set("include.path", join(tree, "gen/a.cfg"));
      set("core.hooksPath", "gen/_");
      const keep = ["gen/a.cfg", "gen/_/pre-commit"];
      const recorded = await gitSettings(tree, env, { keep, record: true });
      writeFileSync(join(tree, "gen/a.cfg"), "[alias]\n\tzz = diff\n");
      plant(join(tree, "gen/_/pre-commit"));
      const names = async (options: { keep?: string[] }, leaves: "all" | "hooks") =>
        settingChanges(recorded, await gitSettings(tree, env, options), leaves).map(({ name }) => name);
      const both = ['git hook "gen/_/pre-commit"', 'git setting "alias.zz"'];
      expect(await names({ keep }, "all")).toEqual(both);
      expect(await names({ keep }, "hooks")).toEqual(both);
    }),
  );

  test(
    "one that is there twice only where both may go: a setting that another file sets too, and a file that two of them name",
    inRepository(async () => {
      mkdirSync(join(tree, "gen"));
      writeFileSync(join(tree, "gen/a.cfg"), "[alias]\n\tzz = status\n");
      set("include.path", join(tree, "gen/a.cfg"));
      set("alias.zz", "status");
      const both = await record();
      rmSync(join(tree, "gen"), { recursive: true });
      expect(await since(both, "all")).toEqual(['git setting "alias.zz"']);
      // A program that the turn names in the global configuration, and includes by one of the repository.
      const recorded = await record();
      writeFileSync(join(git, "x"), "");
      globally(`[alias]\n\tx = !sh ${join(git, "x")}\n`);
      set("include.path", join(git, "x"));
      expect(await since(recorded)).toContain('git file ".git/x"');
    }),
  );

  test(
    "a hook that git ignored and no longer does, or that a turn has git ignore, is named after a gate command",
    inRepository(async () => {
      set("core.hooksPath", "cfg");
      const recorded = await record();
      plant(join(tree, "cfg/pre-commit"));
      expect(await since(recorded, "hooks")).toEqual(['git hook "cfg/pre-commit"']);
      mkdirSync(join(git, "info"), { recursive: true });
      writeFileSync(join(git, "info/exclude"), "pre-commit\n");
      expect(await since(recorded)).toEqual(['git hook "cfg/pre-commit"']);
    }),
  );

  test(
    "a variable that names a program and is not set where the run is resumed",
    inRepository(async () => {
      env.GIT_SSH_COMMAND = harmless(join(git, "ssh"));
      const recorded = await record();
      expect(Object.keys(recorded)).toContain('git file ".git/ssh"');
      delete env.GIT_SSH_COMMAND;
      expect(await since(recorded)).toEqual([]);
      env.GIT_SSH_COMMAND = plant(join(git, "ssh"));
      expect(await since(recorded)).toEqual(['git file ".git/ssh"']);
    }),
  );

  test(
    "a pattern of an alias that a file of the git directory has the name of, as a person switches the branch of their checkout",
    inRepository(async () => {
      const filters = ["grep -v '/HEAD'", 'grep -v "/HEAD"', "grep -v /HEAD", `sh -c 'grep -v "/HEAD"'`];
      const aliases = filters.map((filter, at) => `\tx${at} = "!git branch -r | ${filter.replaceAll('"', '\\"')}"\n`);
      globally(`[alias]\n${aliases.join("")}`);
      const recorded = await record();
      repo.git("symbolic-ref", "HEAD", "refs/heads/other");
      expect(await since(recorded)).toEqual([]);
    }),
  );

  test(
    "an empty core.hooksPath, with which git runs no hook, is read",
    inRepository(async () => {
      globally("[core]\n\thooksPath =\n");
      const recorded = await record();
      expect(await since(recorded)).toEqual([]);
      plant(join(git, "hooks/pre-commit"));
      expect(await since(recorded)).toEqual(['git hook ".git/hooks/pre-commit"']);
    }),
  );

  test(
    "a trace that git writes in the repository, where a variable or a setting names it",
    inRepository(async () => {
      env.GIT_TRACE2_EVENT = join(git, "events");
      globally(`[trace2]\n\tnormalTarget = ${join(git, "trace")}\n`);
      starts("git status", env);
      const recorded = await record();
      starts("git status", env);
      expect(await since(recorded)).toEqual([]);
    }),
  );
});

test(
  "a file that GIT_CONFIG names counts in the git directory, and not once the variable is gone or where it is the commit's (CORE-1625)",
  inRepository(async () => {
    env.GIT_CONFIG = join(git, "tools.cfg");
    writeFileSync(env.GIT_CONFIG, "[tool]\n\tlint = true\n");
    const recorded = await record();
    expect(recorded['git file ".git/tools.cfg"']).toBeDefined();
    writeFileSync(env.GIT_CONFIG, "[tool]\n\tlint = false\n");
    expect(await since(recorded)).toEqual(['git file ".git/tools.cfg"']);
    delete env.GIT_CONFIG;
    expect(await since(recorded)).toEqual([]);
    env.GIT_CONFIG = "cfg/a.cfg";
    const inTree = await record();
    writeFileSync(join(tree, "cfg/a.cfg"), "[tool]\n\tlint = false\n");
    expect(await since(inTree)).toEqual([]);
  }),
);

test(
  "values of a million characters are read in seconds, and what a stop shows of them is cut (CORE-1625)",
  inRepository(async () => {
    const recorded = await record();
    const long = ["a:", "\\n"].map((part) => part.repeat(500_000));
    writeFileSync(
      join(git, "config"),
      `${readFileSync(join(git, "config"), "utf8")}[long]\n${long.map((value, at) => `\tx${at} = "${value}"\n`).join("")}`,
    );
    const started = performance.now();
    const says = (await changes(recorded)).map((change) => change.says);
    expect(performance.now() - started).toBeLessThan(20_000);
    expect(says).toHaveLength(long.length);
    for (const line of says) expect(line.length).toBeLessThan(1_000);
  }),
);

describe("what every worktree shares (CORE-1608)", () => {
  /** What one run keeps for the next, read in the repository's git directory. */
  const shared = (): Promise<Record<string, GitSetting>> => gitSettings(git, env, { shared: true });
  const named = async (before: Record<string, GitSetting>): Promise<string[]> =>
    settingChanges(before, await gitSettings(git, env, { shared: true, before })).map(({ name }) => name);

  test(
    "is the same whatever a worktree holds, and whichever there are",
    inRepository(async () => {
      set("core.hooksPath", "gen/_");
      set("include.path", "../.gitconfig");
      set("extensions.worktreeConfig", "true");
      const before = await shared();
      expect(Object.keys(before)).toContain('git setting "core.hookspath"');
      plant(join(tree, "gen/_/pre-commit"));
      writeFileSync(join(tree, ".gitconfig"), fsmonitor());
      repo.git("-C", tree, "sparse-checkout", "set", "--no-cone", "/*");
      expect(readFileSync(join(ownGit(), "config.worktree"), "utf8")).toContain("sparseCheckout");
      const third = join(top, "third");
      repo.git("worktree", "add", "--quiet", "--detach", third);
      expect(await named(before)).toEqual([]);
      const with3 = await shared();
      repo.git("worktree", "remove", "--force", third);
      expect(await named(with3)).toEqual([]);
      rmSync(join(tree, ".gitconfig"));
    }),
  );

  test(
    "holds the hooks, the settings, the attributes and the programs of the git directory",
    inRepository(async () => {
      const before = await shared();
      plant(join(git, "hooks/pre-commit"));
      mkdirSync(join(git, "info"), { recursive: true });
      writeFileSync(join(git, "info/attributes"), "a.txt filter=x\n");
      set("core.fsmonitor", harmless(join(git, "x.sh")));
      const names = [
        'git file ".git/info/attributes"',
        'git hook ".git/hooks/pre-commit"',
        'git setting "core.fsmonitor"',
      ];
      expect(await named(before)).toEqual(names);
      const later = await shared();
      plant(join(git, "x.sh"));
      expect(await named(later)).toEqual(['git file ".git/x.sh"']);
    }),
  );
});

test(
  "git runs no command an ext:: URL names where a setting or a variable allows that transport, in another repository too",
  inRepository(async () => {
    const list = `git ls-remote "ext::${program}"`;
    set("protocol.allow", "always");
    expect(starts(list, env)).toBe(true);
    const never = withoutCommandUrls(env);
    expect(starts(list, never)).toBe(false);
    const other = `git init --quiet gen/other && cd gen/other && git config protocol.ext.allow always && ${list}`;
    expect(starts(other, never)).toBe(false);
    expect(starts(`rm -rf gen; ${other}`, env)).toBe(true);
    // What the command itself sets still counts, which is the way out docs/LIMITS.md names.
    expect(starts(list.replace("git ", "git -c protocol.ext.allow=always "), never)).toBe(true);
    repo.git("config", "--unset", "protocol.allow");
    env.GIT_ALLOW_PROTOCOL = "file:ext";
    expect(starts(list, env)).toBe(true);
    expect(starts(list, withoutCommandUrls(env))).toBe(false);
    expect(starts(`GIT_ALLOW_PROTOCOL=ext ${list}`, withoutCommandUrls(env))).toBe(true);
  }),
);
