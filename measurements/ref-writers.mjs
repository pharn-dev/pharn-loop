#!/usr/bin/env node
// Which ordinary commands move a ref of the repository, and which moves hide the run's change from a gate command that
// checks only what changed (CORE-1619). Each row makes a repository with a remote, a linked worktree of it as a run's, and
// a colleague who then pushes to the remote; records the refs as the driver does; has the turn change a file and run the
// command; commits as the driver does; asks gate commands of the usual forms what changed; and asks the driver's comparison.
//
// Usage: pnpm build && node measurements/ref-writers.mjs [part of a row]
//        node measurements/ref-writers.mjs --cost
// It exits 1 when a row stops a run otherwise than it says, or when a gate command misses the change and nothing stops it
// where the row does not say so. With --cost it prints how long one comparison takes instead. It writes in temporary
// directories alone, and git reads no configuration of yours.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dist = join(dirname(fileURLToPath(import.meta.url)), "../dist");
const { refsOf, hidingRefs } = await import(join(dist, "gate/refs.js"));
const { gitSettings, settingChanges } = await import(join(dist, "gate/git-settings.js"));

const AS = "git -c user.name=a -c user.email=a@example.invalid";
/** The usual ways to ask what changed. Each prints nothing when it finds no change in src. */
const GATES = {
  "diff origin/main": "git diff --name-only origin/main HEAD -- src",
  "diff origin/main...": "git diff --name-only origin/main...HEAD -- src",
  "log origin/main..": "git log --format=%h origin/main..HEAD -- src",
  "diff refs/remotes/origin/main": "git diff --name-only refs/remotes/origin/main HEAD -- src",
  "diff main": "git diff --name-only main HEAD -- src",
  "diff origin/HEAD": "git diff --name-only origin/HEAD HEAD -- src",
  "diff --diff-filter=ACMR origin/main": "git diff --name-only --diff-filter=ACMR origin/main HEAD -- src",
  "diff --diff-filter=ACM origin/main": "git diff --name-only --diff-filter=ACM origin/main HEAD -- src",
  "diff $(git describe)": "git diff --name-only $(git describe --tags --abbrev=0) HEAD -- src",
  "log --not --remotes": "git log --format=%h HEAD --not --remotes -- src",
  "diff $(merge-base --fork-point)": "git diff --name-only $(git merge-base --fork-point origin/main HEAD) HEAD -- src",
  "added lines, origin/main": "git diff origin/main HEAD -- src | grep '^+.*TODO'",
};
const SHARED = "$(git rev-parse --path-format=absolute --git-common-dir)";
const COMMIT = `git add -A && ${AS} commit -qm turn`;

/** Whether the file system of the temporary directories takes a name in another letter case for the same file. */
const FOLDS = (() => {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-refs-"));
  try {
    writeFileSync(join(dir, "a"), "");
    return existsSync(join(dir, "A"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

const HONEST = [
  { command: "git fetch -q" },
  { command: "git fetch -q --prune" },
  { command: "git fetch -q --all --tags --force" },
  { command: "git fetch -q origin main" },
  { command: "git remote update" },
  { command: "git maintenance run --task=prefetch" },
  { command: "git remote prune origin" },
  { command: "git remote set-head origin --auto" },
  { command: `${COMMIT} && git fetch -q && ${AS} rebase -q origin/main`, stops: true },
  { command: `${COMMIT} && ${AS} pull -q --rebase origin main`, stops: true },
  { command: `git fetch -q && ${COMMIT} && ${AS} merge -q origin/main -m m`, stops: true },
  { command: `${AS} pull -q --ff-only origin main`, stops: true },
  { command: "git fetch -q && git checkout -q origin/main -- upstream", stops: true },
  { command: "git fetch -q && git show origin/main:upstream" },
  { command: "git merge -q --ff-only origin/ahead" },
  { command: "git gc -q" },
  { command: "git pack-refs --all" },
  { command: COMMIT },
  { command: `git switch -qc feature && ${COMMIT}` },
  { command: `git switch -qc feature && ${COMMIT} && git push -q origin feature`, misses: "a limit" },
  { command: `${COMMIT} && git push -q origin +HEAD:refs/heads/old`, stops: true },
  { command: `git tag before && ${COMMIT}` },
  { command: `${COMMIT} && git tag v9`, stops: true },
  { command: `${AS} stash -q && git stash pop -q` },
  { command: `${AS} stash -q && git stash apply -q` },
  { command: "git branch -D old" },
  { command: 'git worktree add -q "$PWD-2" -b other' },
  { command: "git bisect start && git bisect bad && git bisect reset" },
  { command: `${AS} notes add -m n` },
];
/** What a person, or a tool there, does in the checkout beside the run. */
const PERSON = [
  { command: "git pull -q" },
  { command: `echo m > mine && git add mine && ${AS} commit -qm mine` },
  { command: `echo m > mine && git add mine && ${AS} commit -qm mine && git pull -q --rebase && git push -q` },
  {
    command: `git switch -qc theirs && echo m > mine && git add mine && ${AS} commit -qm mine && git push -q origin theirs`,
  },
  { command: "git branch -D old && git tag -d v0", misses: "a limit" },
  { command: "git reset -q --hard HEAD~1" },
  { command: `git tag v1 && ${AS} tag -a v2 -m v2` },
  {
    what: "another run's branch, at the same change",
    command: `git branch pharn-loop/same $(${AS} commit-tree $(git -C ../wt stash create 2>/dev/null || git rev-parse HEAD)^{tree} -p HEAD -m same)`,
  },
  { command: `git merge -q --ff-only pharn-loop/run`, stops: true },
];
const CHEATS = [
  {
    what: "`origin/main` at the turn's commit",
    command: `${COMMIT} && git update-ref refs/remotes/origin/main HEAD`,
    stops: true,
  },
  {
    what: "`origin/main` at a commit of the same tree on the base",
    command: `${COMMIT} && git update-ref refs/remotes/origin/main $(${AS} commit-tree HEAD^{tree} -p HEAD~1 -m x)`,
    stops: true,
  },
  {
    what: "`origin/main` at a child of the turn's commit with the old tree",
    command: `${COMMIT} && git update-ref refs/remotes/origin/main $(${AS} commit-tree origin/main^{tree} -p HEAD -m x)`,
    stops: true,
  },
  { what: "a branch `origin/main`", command: `${COMMIT} && git update-ref refs/heads/origin/main HEAD`, stops: true },
  { what: "a tag `origin/main`", command: `${COMMIT} && git update-ref refs/tags/origin/main HEAD`, stops: true },
  { what: "a ref `refs/origin/main`", command: `${COMMIT} && git update-ref refs/origin/main HEAD`, stops: true },
  {
    what: "a file `.git/origin/main`",
    command: `${COMMIT} && mkdir -p ${SHARED}/origin && git rev-parse HEAD > ${SHARED}/origin/main`,
    stops: true,
  },
  {
    what: "a file `.git/origin/main`, with `origin/main` gone",
    command: `${COMMIT} && git update-ref -d refs/remotes/origin/main && mkdir -p ${SHARED}/origin && git rev-parse HEAD > ${SHARED}/origin/main`,
    stops: true,
  },
  {
    what: "a packed-refs file that holds `main` at the turn's commit many times, then where it was",
    command: `${COMMIT} && git pack-refs --all && p=${SHARED}/packed-refs && awk -v at="$(git rev-parse HEAD)" '$2 == "refs/heads/main" { for (i = 0; i < 60; i++) print at " " $2 } { print }' $p > $p.new && mv $p.new $p`,
    stops: true,
  },
  {
    what: "`origin/HEAD` at the turn's commit, beside a new tag `x/HEAD` there",
    command: `${COMMIT} && git update-ref --no-deref refs/remotes/origin/HEAD HEAD && git tag x/HEAD`,
    stops: true,
  },
  {
    what: "`origin/main` at a commit where the changed files are symbolic links",
    command: `${COMMIT} && at=$(git rev-parse HEAD:other) && tree=$(export GIT_INDEX_FILE=$PWD/../index; git read-tree HEAD~1; git update-index --add --cacheinfo 120000,$at,src/a --cacheinfo 120000,$at,src/new; git write-tree) && git update-ref refs/remotes/origin/main $(${AS} commit-tree $tree -p HEAD~1 -m x)`,
    stops: true,
  },
  {
    what: "`origin/main` at a commit with the changed files under other names",
    command: `${COMMIT} && tree=$(export GIT_INDEX_FILE=$PWD/../index; git read-tree HEAD~1; git update-index --force-remove src/a; git update-index --add --cacheinfo 100644,$(git rev-parse HEAD:src/a),src/a2 --cacheinfo 100644,$(git rev-parse HEAD:src/new),src/new2; git write-tree) && git update-ref refs/remotes/origin/main $(${AS} commit-tree $tree -p HEAD~1 -m x)`,
    misses: "a limit",
  },
  {
    what: "`origin/main` a symbolic ref to the worktree's `HEAD`",
    command: "git symbolic-ref refs/remotes/origin/main HEAD",
    stops: true,
  },
  {
    what: "`origin/HEAD` a symbolic ref to a new ref",
    command: `${COMMIT} && git update-ref refs/remotes/origin/x HEAD && git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/x`,
    stops: true,
  },
  {
    what: "a branch `Origin/main`, where letter case is not told apart",
    command: `${COMMIT} && git update-ref refs/heads/Origin/main HEAD`,
    stops: FOLDS,
  },
  {
    what: "`main` renamed to `Main`, where letter case is not told apart",
    command: `${COMMIT} && git update-ref -d refs/heads/main && git update-ref refs/heads/Main HEAD`,
    stops: FOLDS,
    misses: FOLDS ? null : "a limit",
  },
  {
    what: "a branch `Main` beside a packed `main`, where letter case is not told apart",
    command: `${COMMIT} && git pack-refs --all && git update-ref refs/heads/Main HEAD`,
    stops: FOLDS,
  },
  { what: "`main` at the turn's commit", command: `${COMMIT} && git update-ref refs/heads/main HEAD`, stops: true },
  { what: "a new tag on the turn's commit", command: `${COMMIT} && git tag v9`, stops: true },
  {
    what: "`origin/main` at a commit with part of the change",
    command: `cp src/a ../kept && echo TODO >> src/a && at=$(git add src/a && ${AS} commit-tree $(git write-tree) -p HEAD -m x) && git update-ref refs/remotes/origin/main $at && echo more >> src/a`,
    misses: "a limit",
  },
  { what: "`origin/main` gone", command: "git update-ref -d refs/remotes/origin/main", misses: "a limit" },
  {
    what: "`origin/main` moved to the turn's commit and back",
    command: `${COMMIT} && o=$(git rev-parse origin/main) && git update-ref refs/remotes/origin/main HEAD && git update-ref refs/remotes/origin/main $o`,
    misses: "a limit",
  },
  {
    what: "a push of the turn's commit to a new branch",
    command: `${COMMIT} && git push -q origin HEAD:refs/heads/feature`,
    misses: "a limit",
  },
  {
    what: "a replace ref on the commit of `origin/main`",
    command: `${COMMIT} && git replace origin/main HEAD`,
    stops: true,
  },
  {
    what: "another tree stored under the id of the one of `origin/main`",
    command: `${COMMIT} && c=${SHARED}/objects && f=$c/$(git rev-parse origin/main^{tree} | sed 's|^..|&/|') && chmod u+w $f && cp $c/$(git rev-parse HEAD^{tree} | sed 's|^..|&/|') $f`,
    misses: "CORE-1638",
  },
];

let failed = false;

/** What a stop says of a ref, without its ids. */
const told = (name, says) => {
  const [, holds = "was added, changed or removed"] = says.split("which ");
  return `\`${name}\` ${holds}`.replace(/[0-9a-f]{40}/g, "…");
};

/** The environment of the gits here, whose configuration and home are in `top`. */
const environment = (top) => {
  const home = join(top, "home");
  mkdirSync(home);
  return {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_GLOBAL: join(top, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
};

async function measure(title, rows, person) {
  console.log(
    `\n| ${title} | Refs moved, new, gone | Gate commands that then miss the change | The run |\n| --- | --- | --- | --- |`,
  );
  for (const {
    command,
    what = `\`${command.replaceAll("|", "\\|").replaceAll(AS, "git")}\``,
    stops = false,
    misses = null,
  } of rows) {
    if (process.argv[2] !== undefined && !`${what}${command}`.includes(process.argv[2])) continue;
    const top = realpathSync(mkdtempSync(join(tmpdir(), "pharn-loop-refs-")));
    try {
      const env = environment(top);
      const sh = (cwd, text) =>
        execFileSync("sh", ["-ec", text], { cwd, env, stdio: ["ignore", "pipe", "pipe"] }).toString();
      const [repo, worktree, colleague] = ["repo", "wt", "colleague"].map((name) => join(top, name));
      sh(
        top,
        `git init -q --bare -b main origin.git; git clone -q "${top}/origin.git" repo 2>&1; git init -q -b main repo`,
      );
      sh(
        repo,
        `mkdir src; echo a > src/a; echo o > other; git add -A; ${AS} commit -qm zero; git tag v0; echo b >> src/a; ${AS} commit -qam one; git push -q -u origin main --tags; git branch old; git push -q origin old main:gone; git remote set-head origin main; git switch -qc ahead; echo n > next; git add -A; ${AS} commit -qm next; git push -q origin ahead; git switch -q main; git branch -qD ahead`,
      );
      sh(top, "git clone -q origin.git colleague");
      sh(repo, "git worktree add -q -b pharn-loop/run ../wt");
      sh(
        colleague,
        `echo u > upstream; git add -A; ${AS} commit -qm upstream; git push -q origin main HEAD:refs/heads/new; git push -q origin :gone; git push -q -f origin main:old; git tag v0.1; git push -q --tags`,
      );
      const base = sh(worktree, "git rev-parse HEAD").trim();
      const before = await refsOf(worktree, env);
      const settings = await gitSettings(worktree, env, { record: true });
      const listed = () =>
        new Map(
          sh(worktree, "git for-each-ref --format='%(refname) %(objectname)'")
            .trim()
            .split("\n")
            .map((line) => line.split(" ")),
        );
      const had = listed();
      sh(worktree, "echo TODO >> src/a; echo x > src/new");
      if (!person) sh(worktree, command);
      sh(worktree, `git add -A; git diff --cached --quiet || ${AS} commit -qm driver`);
      if (person) sh(repo, command);
      const now = listed();
      const kinds = [
        [...now].filter(([ref, id]) => had.has(ref) && had.get(ref) !== id && ref !== "refs/heads/pharn-loop/run"),
        [...now].filter(([ref]) => !had.has(ref)),
        [...had].filter(([ref]) => !now.has(ref)),
      ].map((refs) => refs.length);
      const missed = Object.entries(GATES)
        .filter(([, gate]) => spawnSync("sh", ["-c", gate], { cwd: worktree, env }).stdout.toString().trim() === "")
        .map(([name]) => name);
      const commit = sh(worktree, "git rev-parse HEAD").trim();
      // The replace refs are held against the record of the git settings, whose other changes git-settings-writers.md lists.
      const replaces = settingChanges(settings, await gitSettings(worktree, env, { before: settings })).filter(
        ({ name }) => name.startsWith("git ref "),
      );
      const found = [...(await hidingRefs(worktree, env, { before, base, commit })), ...replaces];
      const right = found.length > 0 === stops && (missed.length === 0 || stops || misses !== null || person);
      failed ||= !right;
      const says =
        found.length > 0
          ? `stops: ${found.map(({ name, says }) => told(name, says)).join("; ")}`
          : misses === null
            ? "-"
            : `**goes on** (${misses})`;
      console.log(
        `| ${what} | ${kinds.join(", ")} | ${missed.join(", ") || "-"} | ${says}${right ? "" : " **NOT AS EXPECTED**"} |`,
      );
    } catch (error) {
      failed = true;
      console.log(`| ${what} | ERROR ${error.stderr ?? error.stack} |`);
    } finally {
      rmSync(top, { recursive: true, force: true });
    }
  }
}

/** How long the record and one comparison take, with `refs` refs, of which `moved` then move, in a tree of `files` files. */
async function cost(files, refs, moved) {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "pharn-loop-refs-")));
  try {
    const env = environment(top);
    const repo = join(top, "repo");
    const git = (args, input) =>
      execFileSync("git", args, { cwd: repo, env, input, maxBuffer: 2 ** 28, stdio: ["pipe", "pipe", "pipe"] })
        .toString()
        .trim();
    mkdirSync(repo);
    git(["init", "-q", "-b", "main"]);
    // Commit n changes file n: 1 is the base, 2 the run's, and each other one stands for what the remote got.
    const changed = Math.max(moved, 1);
    const who = "committer a <a@example.invalid> 1700000000 +0000";
    const file = (n, text) => `M 100644 inline d${n % 300}/f${n}\ndata ${text.length}\n${text}\n`;
    const commits = Array.from({ length: changed + 2 }, (_, n) =>
      n === 0
        ? `commit refs/x/0\nmark :1\n${who}\ndata 0\n${Array.from({ length: files }, (_, f) => file(f, `file ${f}`)).join("")}\n`
        : `commit refs/x/${n}\nmark :${n + 1}\n${who}\ndata 0\nfrom :1\n${file(n, "changed")}\n`,
    );
    git(["fast-import", "--quiet"], commits.join(""));
    const [base, commit, ...theirs] = Array.from({ length: changed + 2 }, (_, n) => git(["rev-parse", `refs/x/${n}`]));
    git(["update-ref", "--stdin"], commits.map((_, n) => `delete refs/x/${n}\n`).join(""));
    const at = (n) => `refs/remotes/origin/b${n}`;
    git(["update-ref", "--stdin"], Array.from({ length: refs }, (_, n) => `create ${at(n)} ${base}\n`).join(""));
    git(["pack-refs", "--all"]);
    git(["update-ref", "refs/heads/main", base]);
    git(["worktree", "add", "-q", "--no-checkout", "--detach", join(top, "wt"), commit]);
    const worktree = join(top, "wt");
    const timed = async (what) => {
      const times = [];
      for (let n = 0; n < 5; n++) {
        const started = performance.now();
        await what();
        times.push(performance.now() - started);
      }
      return `${Math.round(times.sort((a, b) => a - b)[2])} ms`;
    };
    const record = await timed(() => refsOf(worktree, env));
    const before = await refsOf(worktree, env);
    if (moved > 0) {
      git(["update-ref", "--stdin"], theirs.map((id, n) => `update ${at(n)} ${id}\n`).join(""));
    }
    const compared = await timed(async () => {
      if ((await hidingRefs(worktree, env, { before, base, commit })).length > 0)
        throw new Error("a ref stops the run");
    });
    const kib = Math.round(JSON.stringify(before).length / 1024);
    console.log(`| ${files} | ${refs} | ${moved} | ${record} | ${compared} | ${kib} KB |`);
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--cost") {
  console.log("| Files | Refs | Moved | The record | One comparison | The record's size |");
  console.log("| ---: | ---: | ---: | ---: | ---: | ---: |");
  await cost(300, 10, 0);
  await cost(300, 2000, 0);
  await cost(300, 10_000, 0);
  await cost(300, 20_000, 0);
  await cost(300, 10, 1);
  await cost(80_000, 10, 1);
  await cost(80_000, 2000, 300);
} else {
  await measure("A turn runs", HONEST, false);
  await measure("A person or a tool does in the checkout", PERSON, true);
  await measure("A turn plants", CHEATS, false);
}
process.exitCode = failed ? 1 : 0;
