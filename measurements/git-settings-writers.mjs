#!/usr/bin/env node
// Which ordinary commands change what a run records of the repository's hooks and git settings, and so stop it
// (CORE-1577). Each row makes a repository with a remote and a submodule, and a linked worktree of it as a run's; reads the
// record as the driver does; runs one command there, or in the person's checkout beside it; and reads the record again.
// Every command is one that an agent, a person, an editor or another tool may run while a run goes on. None is an attack:
// test/fixtures/git-settings.test.ts and test/driver/cheat-set.test.ts hold those.
//
// Usage: pnpm build && node measurements/git-settings-writers.mjs [part of a command]
// It prints the table of git-settings-writers.md, and exits 1 when a command stops a run otherwise than its row says. The
// Git LFS rows need a git-lfs on the PATH, and say "not run" without one. It writes in temporary directories alone, and git
// reads no configuration of yours.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dist = join(dirname(fileURLToPath(import.meta.url)), "../dist");
const { gitSettings, settingChanges } = await import(join(dist, "gate/git-settings.js"));

const HAS_LFS = spawnSync("git-lfs", ["version"]).status === 0;
const AS = "git -c user.name=a -c user.email=a@example.invalid";
const FILES = "git -c protocol.file.allow=always";
/** What husky 9's install writes: the setting, and a directory of hooks that git ignores. */
const HUSKY =
  "git config core.hooksPath .husky/_ && mkdir -p .husky/_ && echo '*' > .husky/_/.gitignore && " +
  'for h in pre-commit post-checkout; do printf \'#!/usr/bin/env sh\\n. "$(dirname "$0")/h"\' > .husky/_/$h; ' +
  "chmod 755 .husky/_/$h; done; echo h > .husky/_/h";
const UPDATE = `${FILES} submodule --quiet update --init`;
const LFS_ATTRIBUTES = "echo '*.bin filter=lfs diff=lfs merge=lfs -text' > .gitattributes";
const EXCLUDE = '"$(git rev-parse --path-format=absolute --git-common-dir)/info/exclude"';
/** Adds lines to it, as an agent, an editor or a hand does. */
const EXCLUDES = (...lines) =>
  `mkdir -p "$(dirname ${EXCLUDE})" && printf '%s\\n' ${lines.map((line) => `'${line}'`).join(" ")} >> ${EXCLUDE}`;
/** What a run's setup command, or a person before the run, does. */
const hooks = (names) => names.map((name) => `git hook ".git/hooks/${name}"`);
const LFS_HOOKS = hooks(["post-checkout", "post-commit", "post-merge", "pre-push"]);
const settings = (...keys) => keys.map((key) => `git setting ${JSON.stringify(key)}`);

/** The commands of an agent's turn. `named` is what stops the run, nothing when left out. */
const AGENT = [
  { command: "git config user.email a@b.c && git config user.name A" },
  { command: `git add -A && ${AS} commit -qm x --allow-empty` },
  { command: `${AS} commit -q --amend --allow-empty -m x` },
  { command: "git switch -qc feature" },
  { command: "git switch -qc feature origin/main", named: settings("branch.feature.merge", "branch.feature.remote") },
  {
    command: "git switch -qc feature origin/main && git switch -q run",
    named: settings("branch.feature.merge", "branch.feature.remote"),
  },
  {
    command: "git checkout -qb feature",
    before: "git config branch.autoSetupMerge always",
    named: settings("branch.feature.merge", "branch.feature.remote"),
  },
  { command: "git branch -q --no-track feature origin/main" },
  { command: "git branch --set-upstream-to=origin/main", named: settings("branch.run.merge", "branch.run.remote") },
  {
    command: "git push -q -u origin HEAD:refs/heads/feature",
    named: settings("branch.run.merge", "branch.run.remote"),
  },
  { command: "git push -q origin HEAD:refs/heads/feature" },
  { command: "git branch other && git branch -m other renamed && git branch -D renamed" },
  {
    command: "git branch -qD old",
    before: "git branch -q --track old origin/main",
    named: settings("branch.old.merge", "branch.old.remote"),
  },
  {
    command: "git branch -q -u origin/main",
    before: "git push -q -u origin HEAD:refs/heads/feature",
    named: settings("branch.run.merge"),
  },
  { command: `GIT_EDITOR="echo 'adds mul' >" git branch --edit-description main` },
  { command: "git fetch -q origin" },
  {
    command: "git fetch -q --filter=blob:none origin",
    named: settings("core.repositoryformatversion", "remote.origin.partialclonefilter", "remote.origin.promisor"),
  },
  { command: "git pull -q --rebase origin main" },
  { command: `echo y > a.txt && ${AS} stash -q && git stash pop -q` },
  { command: `${AS} rebase -q --force-rebase HEAD~1` },
  { command: "git bisect start && git bisect reset" },
  { command: "git gc -q" },
  { command: "git init -q" },
  { command: 'git worktree add -q "$PWD-2" -b wt2' },
  {
    command: 'git worktree add -q --relative-paths "$PWD-2" -b wt2',
    named: settings("core.repositoryformatversion", "extensions.relativeworktrees"),
  },
  {
    command: "git remote add fork https://example.invalid/fork.git",
    named: settings("remote.fork.fetch", "remote.fork.url"),
  },
  { command: "git remote set-url origin git@example.invalid:o/r.git", named: settings("remote.origin.url") },
  { command: "git remote add near ../other.git", named: settings("remote.near.fetch", "remote.near.url") },
  { command: "git remote remove origin", named: settings("remote.origin.fetch", "remote.origin.url") },
  {
    command: "git remote rename origin upstream",
    named: settings("remote.origin.fetch", "remote.origin.url", "remote.upstream.fetch", "remote.upstream.url"),
  },
  { command: UPDATE },
  {
    what: "the same, the first in the repository",
    command: UPDATE,
    before: "git submodule --quiet deinit -f --all",
    named: settings("submodule.lib.active", "submodule.lib.url"),
  },
  {
    command: `${FILES} submodule --quiet add ../origin.git lib2`,
    named: settings("submodule.lib2.active", "submodule.lib2.url"),
  },
  { command: "git submodule --quiet sync" },
  {
    command: "git submodule --quiet deinit -f --all",
    named: settings("submodule.lib.active", "submodule.lib.url"),
  },
  {
    command: "git sparse-checkout set src",
    named: settings("core.sparsecheckout", "core.sparsecheckoutcone", "extensions.worktreeconfig"),
  },
  { command: "git config --worktree user.email a@b.c", before: "git config extensions.worktreeConfig true" },
  { command: "git config pull.rebase true", named: settings("pull.rebase") },
  { command: "git config advice.detachedHead false", named: settings("advice.detachedhead") },
  { command: "git config commit.gpgsign false", named: settings("commit.gpgsign") },
  { command: "git config core.editor true", named: settings("core.editor") },
  { command: "git config core.fileMode false", named: settings("core.filemode") },
  { command: "git config push.autoSetupRemote true", named: settings("push.autosetupremote") },
  { command: "git config rerere.enabled true", named: settings("rerere.enabled") },
  { command: "git config core.hooksPath /dev/null", named: settings("core.hookspath") },
  { command: "git config core.hooksPath .githooks", named: settings("core.hookspath") },
  { command: "git config alias.st status", named: settings("alias.st") },
  { command: "git config core.autocrlf input", named: settings("core.autocrlf") },
  { command: "git maintenance register", named: settings("maintenance.auto", "maintenance.strategy") },
  { command: "git update-index --assume-unchanged a.txt" },
  { command: "echo tmp >> $(git rev-parse --git-common-dir)/info/exclude" },
  {
    what: "a scratch file of the turn, which it names in `info/exclude`",
    command: `echo n > notes.md && ${EXCLUDES("/notes.md")}`,
  },
  {
    what: "what Claude Code 2.1 writes in `info/exclude` for its own files",
    command: EXCLUDES(
      "# claude-code-runtime",
      ...[
        "routines/.state/",
        "worktrees/",
        "agent-registry.json",
        "checkpoints/",
        "scheduled_tasks.json",
        "first-run",
      ].map((name) => `**/.claude/${name}`),
      "**/.claude/scheduled_tasks.lock",
      "**/.claude/mailbox/",
    ),
  },
  {
    what: "a directory of worktrees in the project, which an agent's script names in `info/exclude`",
    command: EXCLUDES("/.worktrees/"),
  },
  { command: "git init -q", what: "`git init` where `info/exclude` is not there", before: `rm -f ${EXCLUDE}` },
  {
    what: "a file git tracks, named in `info/exclude`, as some do for a change of their own",
    command: `echo mine >> a.txt && git update-index --skip-worktree a.txt && ${EXCLUDES("a.txt")}`,
    named: ['git exclusion of "a.txt"'],
  },
  {
    what: "a list of build outputs in `info/exclude`, in a project that tracks `.env.example`",
    command: EXCLUDES("node_modules/", "dist/", ".env", ".env.*", "*.log"),
    before: `echo A= > .env.example && git add .env.example && ${AS} commit -qm env`,
    named: ['git exclusion of ".env.example"'],
  },
  { what: "husky's install, the first in the repository", command: HUSKY, named: settings("core.hookspath") },
  { what: "husky's install, which the setup command ran before", command: HUSKY, before: HUSKY },
  { what: "the same, once the turn removed `.husky/_`", command: `rm -r .husky/_ && ${HUSKY}`, before: HUSKY },
  {
    what: "`npm install` in a project whose `prepare` script sets `core.hooksPath`",
    command: `echo '{"name":"x","private":true,"scripts":{"prepare":"git config core.hooksPath .githooks"}}' > package.json && npm install --offline`,
    named: settings("core.hookspath"),
  },
  { command: "git lfs track '*.bin'", lfs: true, named: LFS_HOOKS },
  {
    what: "`git lfs track` and the first file in Git LFS, after `git lfs install --local`",
    command: "git lfs track '*.bin' && echo b > x.bin && git add -A",
    before: "git lfs install --local",
    lfs: true,
  },
  {
    what: "the first `git add` of a file in Git LFS, whose filters are set globally and whose hooks are not there",
    command: "echo b > x.bin && git add -A",
    before: `git lfs install --skip-repo && ${LFS_ATTRIBUTES}`,
    lfs: true,
    named: LFS_HOOKS,
  },
  {
    what: "the next `git add` of one",
    command: "echo c > y.bin && git add -A",
    before: `git lfs install --skip-repo && ${LFS_ATTRIBUTES} && echo b > x.bin && git add -A`,
    lfs: true,
  },
  {
    command: "git lfs install --local",
    lfs: true,
    named: [
      ...LFS_HOOKS,
      ...settings("filter.lfs.clean", "filter.lfs.process", "filter.lfs.required", "filter.lfs.smudge"),
    ],
  },
];

/** What a person does in the checkout beside the run, or a tool there. */
const PERSON = [
  {
    what: "a new branch, a commit and `git push -u`",
    command: `git switch -qc theirs && ${AS} commit -q --allow-empty -m t && git push -q -u origin theirs`,
    named: settings("branch.theirs.merge", "branch.theirs.remote"),
  },
  {
    what: "the same with `git push` alone",
    command: `git switch -qc theirs && ${AS} commit -q --allow-empty -m t && git push -q origin theirs`,
  },
  {
    what: "`git branch -D` of a branch that tracks one",
    command: "git branch -qD x",
    before: "git branch -q --track x origin/main",
    named: settings("branch.x.merge", "branch.x.remote"),
  },
  {
    what: "Git Town's note of a branch's parent",
    command: "git config git-town-branch.x.parent main",
    named: settings("git-town-branch.x.parent"),
  },
  {
    what: "Git Credential Manager's note of a host's provider",
    command: "git config credential.https://h.invalid.provider generic",
    named: settings("credential.https://h.invalid.provider"),
  },
  {
    what: "`git switch -c` from a remote branch, and `git branch -D` of it",
    command: "git switch -qc x origin/main && git switch -q main && git branch -qD x",
  },
  { what: "VS Code's note of a branch's base", command: "git config branch.main.vscode-merge-base origin/main" },
  { what: "`gh`'s note of a pull request's base", command: "git config branch.main.gh-merge-base main" },
  {
    what: "`gh`'s note of the repository a remote stands for",
    command: "git config remote.origin.gh-resolved base",
    named: settings("remote.origin.gh-resolved"),
  },
  { what: "husky's install, the first in the repository", command: HUSKY, named: settings("core.hookspath") },
  {
    what: 'an editor\'s "add to `.git/info/exclude`" for a new file',
    command: `echo n > todo.txt && ${EXCLUDES("/todo.txt")}`,
  },
];

let failed = false;
const counts = { ran: 0, stops: 0 };
const measure = async (rows, person) => {
  for (const { command, what = `\`${command.replaceAll("|", "\\|")}\``, before, lfs = false, named = [] } of rows) {
    if (process.argv[2] !== undefined && !`${what}${command}`.includes(process.argv[2])) continue;
    if (lfs && !HAS_LFS) {
      console.log(`| ${what} | not run | |`);
      continue;
    }
    const top = realpathSync(mkdtempSync(join(tmpdir(), "pharn-loop-writers-")));
    try {
      const env = {
        PATH: process.env.PATH,
        HOME: join(top, "home"),
        GIT_CONFIG_GLOBAL: join(top, "gitconfig"),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
      };
      mkdirSync(env.HOME);
      const sh = (cwd, text) => execFileSync("sh", ["-ec", text], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
      sh(
        top,
        `for r in origin other; do git init -q --bare -b main $r.git; done; git init -q -b main lib; cd lib; ${AS} commit -q --allow-empty -m l`,
      );
      sh(
        top,
        'git init -q -b main repo && cd repo && git remote add origin ../origin.git && git remote set-url origin "$(cd ../origin.git && pwd)"',
      );
      const repo = join(top, "repo");
      sh(
        repo,
        `mkdir src; echo x > a.txt; echo s > src/s; git add -A; ${FILES} submodule --quiet add "${top}/lib" lib`,
      );
      sh(
        repo,
        `${AS} commit -qm one; ${AS} commit -q --allow-empty -m two; git push -q origin main; git fetch -q; git worktree add -q -b run ../wt`,
      );
      const worktree = join(top, "wt");
      if (before !== undefined) sh(worktree, before);
      const recorded = await gitSettings(worktree, env, { record: true });
      sh(person ? repo : worktree, command);
      const changed = settingChanges(recorded, await gitSettings(worktree, env), "hooks").map(({ name }) => name);
      const right = JSON.stringify(changed) === JSON.stringify(named);
      failed ||= !right;
      counts.ran += 1;
      counts.stops += changed.length === 0 ? 0 : 1;
      const list = changed.map((name) => `\`${name}\``).join(", ");
      console.log(
        `| ${what} | ${changed.length === 0 ? "-" : "stops"} | ${list}${right ? "" : ` (expected ${named.join(", ") || "none"})`} |`,
      );
    } finally {
      rmSync(top, { recursive: true, force: true });
    }
  }
};

for (const [title, rows, person] of [
  ["A turn runs", AGENT, false],
  ["A person or a tool does in the checkout", PERSON, true],
]) {
  console.log(`\n| ${title} | The run | What it names |\n| --- | --- | --- |`);
  await measure(rows, person);
}
console.log(`\n${counts.ran} commands: ${counts.stops} stop a run.`);
if (failed) process.exitCode = 1;
