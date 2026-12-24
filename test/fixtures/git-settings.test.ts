import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { GitSetting } from "../../src/driver/state.js";
import { gitSettings, type SettingChange, settingChanges, withoutCommandUrls } from "../../src/gate/git-settings.js";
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
];

/** Runs `body` in a repository put back after it. */
const inRepository = (body: () => void) => (): void => {
  env = { ...repo.env };
  try {
    body();
  } finally {
    chmodSync(join(git, "hooks"), 0o755);
    putBack(true);
  }
};
/** What differs from `recorded` now, with what it was and is. */
const changes = (recorded: Record<string, GitSetting>): SettingChange[] =>
  settingChanges(recorded, gitSettings(tree, env, null));
/** The names of what differs from `recorded` now. */
const since = (recorded: Record<string, GitSetting>): string[] => changes(recorded).map(({ name }) => name);

describe("what a turn adds or changes is named", () => {
  test.each(FORMS)("$name", ({ before, turn, command, names }) => {
    inRepository(() => {
      before?.();
      const recorded = gitSettings(tree, env);
      expect(since(recorded)).toEqual([]);
      turn();
      expect(since(recorded)).toContain(names);
      // The form plants something: git starts it.
      expect(starts(command, env)).toBe(true);
    })();
  });

  test(
    "a hook that goes, a hooks directory nobody may list, and one that leads where the build writes",
    inRepository(() => {
      harmless(join(git, "hooks/pre-commit"));
      const recorded = gitSettings(tree, env);
      rmSync(join(git, "hooks/pre-commit"));
      expect(since(recorded)).toEqual(['git hook ".git/hooks/pre-commit"']);
      harmless(join(git, "hooks/pre-commit"));
      expect(since(recorded)).toEqual([]);
      chmodSync(join(git, "hooks/pre-commit"), 0o644);
      expect(since(recorded)).toEqual(['git hook ".git/hooks/pre-commit"']);
      chmodSync(join(git, "hooks/pre-commit"), 0o755);
      chmodSync(join(git, "hooks"), 0o311);
      // Root lists it all the same.
      if (process.getuid?.() !== 0) expect(since(recorded)).toContain('git directory ".git/hooks"');
      chmodSync(join(git, "hooks"), 0o755);
      renameSync(join(git, "hooks"), join(git, "was"));
      symlinkSync(join(tree, "gen/hooks"), join(git, "hooks"));
      expect(since(recorded)).toContain('git directory ".git/hooks"');
      rmSync(join(git, "hooks"));
      renameSync(join(git, "was"), join(git, "hooks"));
    }),
  );

  test.skipIf(process.getuid?.() === 0)(
    "no record is made of a hooks directory nobody may list or a hook nobody may read, whose change would not show",
    inRepository(() => {
      harmless(join(git, "hooks/pre-commit"));
      chmodSync(join(git, "hooks/pre-commit"), 0o311);
      expect(() => gitSettings(tree, env)).toThrow(
        /pre-commit" is not readable \(EACCES\), so no change of it would show/,
      );
      chmodSync(join(git, "hooks/pre-commit"), 0o755);
      chmodSync(join(git, "hooks"), 0o311);
      expect(() => gitSettings(tree, env)).toThrow(/hooks" is not listed \(EACCES\), so no change of it would show/);
    }),
  );

  test(
    "files outside the repository that include each other by many names are each read once",
    inRepository(() => {
      const chain = join(top, "chain");
      for (const dir of ["a", "b"]) mkdirSync(join(chain, dir), { recursive: true });
      for (let n = 0; n < 30; n += 1) {
        const next = n === 29 ? join(git, "more") : "";
        const both = ["a", "b"].map((dir) => `\tpath = ${next || `${dir}/../${n + 1}.cfg`}\n`).join("");
        writeFileSync(join(chain, `${n}.cfg`), `[include]\n${both}`);
      }
      writeFileSync(join(git, "more"), "");
      globally(`[includeIf "gitdir:**/gen/other/.git"]\n\tpath = ${join(chain, "0.cfg")}\n`);
      const recorded = gitSettings(tree, env);
      writeFileSync(join(git, "more"), fsmonitor());
      expect(since(recorded)).toEqual(['git setting "core.fsmonitor"']);
      rmSync(chain, { recursive: true });
    }),
  );

  test(
    "a tracked hook that core.hooksPath names in the work tree, and one put there that git does not ignore",
    inRepository(() => {
      writeFileSync(join(tree, "cfg/pre-commit"), "#!/bin/sh\n", { mode: 0o755 });
      set("core.hooksPath", "cfg");
      const recorded = gitSettings(tree, env);
      plant(join(tree, "cfg/pre-commit"));
      plant(join(tree, "cfg/post-merge"));
      expect(since(recorded)).toEqual(['git hook "cfg/post-merge"', 'git hook "cfg/pre-commit"']);
    }),
  );

  test(
    "a config.worktree git cannot parse or nobody can read, an include that leads to itself, and a name for the git directory in another letter case",
    inRepository(() => {
      const recorded = gitSettings(tree, env);
      writeFileSync(join(git, "config.worktree"), `${fsmonitor()}[includeIf "gitdir:x"]\n\tpath = more\n[broken\n`);
      expect(since(recorded)).toEqual(['git file ".git/config.worktree"']);
      mkdirSync(join(git, "dir"));
      writeFileSync(join(git, "more"), "[include]\n\tpath = dir/../more\n\tpath = hooks/../more\n");
      writeFileSync(join(git, "config.worktree"), '[includeIf "gitdir:x"]\n\tpath = more\n');
      expect(since(recorded)).toContain('git setting "includeif.gitdir:x.path"');
      rmSync(join(git, "config.worktree"));
      const file = join(tree, ".git");
      const was = readFileSync(file, "utf8");
      const other = was.replace("/.git/worktrees/", "/.GIT/worktrees/");
      if (!existsSync(other.trim().slice("gitdir: ".length))) return;
      writeFileSync(file, other);
      set("core.fsmonitor", program);
      expect(since(recorded)).toContain('git setting "core.fsmonitor"');
      writeFileSync(file, was);
    }),
  );

  test(
    "a remote, a URL to use in place of another, an attribute and what git diff --check refuses",
    inRepository(() => {
      const recorded = gitSettings(tree, env);
      set("remote.origin.url", "https://h.invalid/x");
      set("url.https://h.invalid/.insteadOf", "https://github.com/");
      set("core.whitespace", "-trailing-space");
      mkdirSync(join(git, "info"), { recursive: true });
      writeFileSync(join(git, "info/attributes"), "*.js -whitespace\n");
      expect(since(recorded)).toEqual([
        'git file ".git/info/attributes"',
        'git setting "core.whitespace"',
        'git setting "remote.origin.url"',
        'git setting "url.https://h.invalid/.insteadof"',
      ]);
    }),
  );
});

test(
  "another git directory that the worktree's own names in commondir is named alone, whatever it holds",
  inRepository(() => {
    const recorded = gitSettings(tree, env);
    cpSync(git, join(top, "other"), { recursive: true });
    writeFileSync(join(ownGit(), "commondir"), `${join(top, "other")}\n`);
    expect(changes(recorded).map(({ says }) => says)).toEqual([
      expect.stringMatching(/^git directory of the worktree: was at ".*\/\.git"; is at ".*\/other"$/),
    ]);
    rmSync(join(top, "other"), { recursive: true });
  }),
);

describe("what a stop says of a change", () => {
  test(
    "what it was and is, and where, as text",
    inRepository(() => {
      set("core.pager", "less");
      set("core.editor", "vi");
      const recorded = gitSettings(tree, env);
      set("core.pager", "x\u001b[2J\u009b");
      repo.git("config", "--unset", "core.editor");
      harmless(join(git, "hooks/pre-commit"));
      expect(changes(recorded).map(({ says }) => says)).toEqual([
        'git hook ".git/hooks/pre-commit": was not there; is a file of 17 bytes, sha256 275239824e00, mode 755',
        'git setting "core.editor": was "vi" in ".git/config"; is not there',
        'git setting "core.pager": was "less" in ".git/config"; is "x\\u001b[2J\\u009b" in ".git/config"',
      ]);
    }),
  );

  test(
    "no secret: not one in a header, a helper or a URL, by its key or its value, and not one in the record",
    inRepository(() => {
      // Made as the test runs, so that no scanner takes it for a secret of this repository.
      const held = Buffer.from("hi:hi").toString("base64");
      const recorded = gitSettings(tree, env);
      set("http.https://h.invalid/.extraheader", `AUTHORIZATION: basic ${held}`);
      set("credential.helper", `!echo password=${held}`);
      set("http.proxy", `http://user:${held}@h.invalid:1`);
      set("remote.x.url", `https://h.invalid/x?q=${held}`);
      set(`url.https://h.invalid/y?q=${held}.insteadOf`, "https://h.invalid/z");
      set("sendemail.smtpPass", held);
      set("core.askPass", "/bin/ask");
      set(`url.https://user:${held}@h.invalid/.insteadOf`, "https://h.invalid/");
      const says = changes(recorded).map((change) => change.says);
      expect(says).toEqual([
        'git setting "core.askpass": was not there; is "/bin/ask" in ".git/config"',
        expect.stringMatching(/^git setting "credential\.helper": was not there; is a value not shown/),
        expect.stringMatching(/^git setting "http\.https:\/\/h\.invalid\/\.extraheader": .*; is a value not shown/),
        'git setting "http.proxy": was not there; is "http://h.invalid:1" in ".git/config"',
        'git setting "remote.x.url": was not there; is "https://h.invalid/x?…" in ".git/config"',
        expect.stringMatching(/^git setting "sendemail\.smtppass": was not there; is a value not shown/),
        'git setting "url.https://h.invalid/.insteadof": was not there; is "https://h.invalid/" in ".git/config"',
        expect.stringMatching(/^git setting "url\.https:\/\/h\.invalid\/y\?…/),
      ]);
      expect(JSON.stringify(gitSettings(tree, env))).not.toContain(held);
    }),
  );
});

describe("what stops no run", () => {
  test(
    "the settings that git, git-lfs, an editor and a person write while a run goes on",
    inRepository(() => {
      const recorded = gitSettings(tree, env);
      for (const [key, value] of [
        ["user.email", "a@example.invalid"],
        ["user.name", "A"],
        ["submodule.lib.url", "../lib"],
        ["submodule.lib.active", "true"],
        ["branch.main.remote", "origin"],
        ["branch.main.merge", "refs/heads/main"],
        ["branch.main.description", "adds mul\nin two lines: a = b.c\n"],
        ["branch.main.vscode-merge-base", "origin/main"],
        ["branch.main.gh-merge-base", "main"],
        ["lfs.repositoryformatversion", "0"],
        ["lfs.https://h.invalid/x.access", "basic"],
        ["lfs.https://h.invalid/x.locksverify", "false"],
        ["pull.rebase", "false"],
        ["pull.ff", "only"],
        ["advice.detachedHead", "false"],
      ] as const) {
        set(key, value);
      }
      expect(since(recorded)).toEqual([]);
    }),
  );

  test(
    "and the same settings with another value, for what is on record or for the run's own branch, are named",
    inRepository(() => {
      set("submodule.lib.url", "../lib");
      set("submodule.lib.active", "true");
      set("branch.main.merge", "refs/heads/main");
      set("branch.other.merge", "refs/heads/other");
      const recorded = gitSettings(tree, env);
      // As `git branch -d other` takes it away.
      repo.git("config", "--remove-section", "branch.other");
      expect(since(recorded)).toEqual([]);
      set("branch.main.merge", "refs/heads/x");
      set("submodule.lib.url", "../lib2");
      repo.git("config", "--unset", "submodule.lib.active");
      set("submodule.vendor.active", "false");
      set("submodule.vendor.update", "none");
      set("lfs.https://h.invalid/x.access", "x");
      set("lfs.customtransfer.x=y.access", "basic");
      set("pull.rebase", "interactive");
      expect(since(recorded)).toEqual([
        'git setting "branch.main.merge"',
        'git setting "lfs.customtransfer.x=y.access"',
        'git setting "lfs.https://h.invalid/x.access"',
        'git setting "pull.rebase"',
        'git setting "submodule.lib.active"',
        'git setting "submodule.lib.url"',
        'git setting "submodule.vendor.active"',
        'git setting "submodule.vendor.update"',
      ]);
    }),
  );

  test(
    "what a branch tracks counts for the branch that is checked out, and stays on record when a turn takes it away before a setup command",
    inRepository(() => {
      set("branch.main.merge", "refs/heads/main");
      const recorded = gitSettings(tree, env);
      repo.git("config", "--remove-section", "branch.main");
      const again = gitSettings(tree, env, recorded);
      expect(settingChanges(recorded, again)).toEqual([]);
      set("branch.main.merge", "refs/heads/x");
      expect(since(again)).toEqual(['git setting "branch.main.merge"']);
      repo.git("-C", tree, "switch", "--quiet", "--create", "work.x");
      set("branch.work.x.merge", "refs/heads/work.x");
      expect(since(again)).toEqual(['git setting "branch.main.merge"', 'git setting "branch.work.x.merge"']);
      repo.git("-C", tree, "switch", "--quiet", "--detach");
      repo.git("branch", "--quiet", "-D", "work.x");
    }),
  );

  test(
    "husky's hooks made again, removed by a turn, or made first by one where the directory is recorded: git ignores them",
    inRepository(() => {
      const install = (): void => {
        plant(join(tree, "gen/_/reference-transaction"));
        set("core.hooksPath", "gen/_");
      };
      set("core.hooksPath", "gen/_");
      const recorded = gitSettings(tree, env);
      install();
      expect(since(recorded)).toEqual([]);
      rmSync(join(tree, "gen"), { recursive: true });
      expect(since(recorded)).toEqual([]);
    }),
  );

  test(
    "an empty core.hooksPath, with which git runs no hook, is read",
    inRepository(() => {
      globally("[core]\n\thooksPath =\n");
      const recorded = gitSettings(tree, env);
      expect(since(recorded)).toEqual([]);
      plant(join(git, "hooks/pre-commit"));
      expect(since(recorded)).toEqual(['git hook ".git/hooks/pre-commit"']);
    }),
  );

  test(
    "a trace that git writes in the repository, where a variable or a setting names it",
    inRepository(() => {
      env.GIT_TRACE2_EVENT = join(git, "events");
      globally(`[trace2]\n\tnormalTarget = ${join(git, "trace")}\n`);
      starts("git status", env);
      const recorded = gitSettings(tree, env);
      starts("git status", env);
      expect(since(recorded)).toEqual([]);
    }),
  );
});

test(
  "git runs no command an ext:: URL names where a setting or a variable allows that transport, in another repository too",
  inRepository(() => {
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
