// Measures the git floor, GIT_MIN_VERSION in src/git.ts, against real git builds. Each git runs the commands whose options
// set the floor, in a scratch repository, and then the worktree tests (test/driver/worktree.test.ts) with that git first
// on the PATH. A command counts as done only when its effect is there: an exit of 0 alone does not say that git knew the
// option.
//
//   node measurements/git-minimum.mjs <git> [<git> ...]
//
// Run `pnpm build` first. Each argument is the path of a git binary, a file named `git`. No global or system git
// configuration is read, and no GIT_* variable is passed on. It prints the two tables of git-minimum.md, and each failed
// test with what it said, and exits 1 when a git the driver accepts fails a command or a test, or passes no test. It exits
// 2, with nothing measured, when a path is not a file named `git` that starts. A git the driver refuses is only shown:
// nothing relies on it. The refusal alone fails most of the tests there, so they run a second time with that git giving
// its version as the minimum: what fails then is what the refusal keeps a run from.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GIT_MIN_VERSION, gitVersionOf, gitVersionRefusal } from "../dist/git.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TESTS = "test/driver/worktree.test.ts";

/**
 * The commands that set the floor, each with the options the driver gives it that need a newer git: the version git's
 * release notes give for them (for `--object-format`, which they do not name, the first whose `git init` manual has it),
 * and what to run it on. `prepare` makes a scratch repository ready, `cwd` is where in it the command runs, and `done`
 * says from what git printed and the repository whether the option did what the driver relies on.
 */
const COMMANDS = [
  {
    name: "git worktree list --porcelain -z",
    since: "2.36",
    args: ["worktree", "list", "--porcelain", "-z"],
    done: ({ stdout, dir }) => stdout.split("\0")[0] === `worktree ${dir}`,
  },
  {
    name: "git add --sparse --all",
    since: "2.34",
    prepare: ({ git, write }) => {
      git("sparse-checkout", "set", "--cone", "kept");
      write("left-out/new.txt", "new\n");
    },
    args: ["add", "--sparse", "--all"],
    done: ({ git }) => git("diff", "--cached", "--name-only") === "left-out/new.txt\n",
  },
  {
    name: "git rev-parse --path-format=absolute",
    since: "2.31",
    args: ["rev-parse", "--path-format=absolute", "--git-path", "objects"],
    done: ({ stdout, dir }) => stdout === `${join(dir, ".git", "objects")}\n`,
  },
  {
    name: "git diff --no-relative",
    since: "2.28",
    prepare: ({ git, write }) => {
      git("config", "diff.relative", "true");
      write("left-out/file.txt", "changed\n");
    },
    cwd: "kept",
    args: ["diff", "--no-relative", "--name-only", "-z"],
    done: ({ stdout }) => stdout === "left-out/file.txt\0",
  },
  {
    name: "git init --object-format=sha256",
    since: "2.27",
    args: ["init", "--quiet", "--bare", "--object-format=sha256", "other"],
    done: ({ git }) => git("-C", "other", "rev-parse", "--show-object-format") === "sha256\n",
  },
  {
    name: "git add --pathspec-from-file=- --pathspec-file-nul",
    since: "2.25",
    prepare: ({ write }) => {
      write("named\nover two lines.txt", "named\n");
      write("other.txt", "other\n");
    },
    args: ["--literal-pathspecs", "add", "--all", "--force", "--pathspec-from-file=-", "--pathspec-file-nul"],
    input: "named\nover two lines.txt\0",
    done: ({ git }) => git("diff", "--cached", "--name-only", "-z") === "named\nover two lines.txt\0",
  },
  {
    name: "git config --type=bool",
    since: "2.18",
    prepare: ({ git }) => git("config", "core.sparseCheckout", "yes"),
    args: ["config", "--type=bool", "--get", "core.sparseCheckout"],
    done: ({ stdout }) => stdout === "true\n",
  },
];

/** The environment a git is measured in: its directory first on the PATH, and no git setting of this machine. */
function envWith(binary) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  return {
    ...env,
    PATH: `${dirname(binary)}${delimiter}${env.PATH ?? ""}`,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

/** Runs `command` in a scratch repository of its own: its exit code, what git said first, and whether it did its work. */
function measure(command, env) {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "pharn-loop-git-minimum-")));
  try {
    const dir = join(top, "repo");
    mkdirSync(dir);
    const run = (args, cwd, input) => spawnSync("git", args, { cwd, env, input, encoding: "utf8" });
    const git = (...args) => {
      const ran = run(args, dir);
      if (ran.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${ran.error?.message ?? ran.stderr.trim()}`);
      return ran.stdout;
    };
    const write = (path, content) => {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    };
    git("init", "--quiet", "--initial-branch=main");
    git("config", "user.name", "measurement");
    git("config", "user.email", "measurement@example.invalid");
    write("kept/file.txt", "kept\n");
    write("left-out/file.txt", "left out\n");
    git("add", "--all");
    git("commit", "--quiet", "--message", "initial");
    command.prepare?.({ git, write });
    const ran = run(command.args, join(dir, command.cwd ?? "."), command.input);
    const done = ran.status === 0 && command.done({ stdout: ran.stdout, dir, git });
    return { exit: ran.status, done, said: (ran.stderr ?? "").split("\n")[0] };
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
}

/** The environment of a git that gives its version as the minimum and hands every other call to the one at `binary`. */
function claimingMinimum(binary, dir) {
  const script = [
    "#!/bin/sh",
    `for arg in "$@"; do [ "$arg" = --version ] && { echo 'git version ${GIT_MIN_VERSION}'; exit 0; }; done`,
    `exec '${binary.replaceAll("'", "'\\''")}' "$@"`,
    "",
  ].join("\n");
  writeFileSync(join(dir, "git"), script, { mode: 0o755 });
  return envWith(join(dir, "git"));
}

/**
 * Runs the worktree tests with the git at `binary`, which gives its version as the minimum when `claiming`: the exit code,
 * how many passed, and each failed test with the first line of what it said.
 */
function worktreeTests(binary, claiming) {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-git-minimum-"));
  try {
    const env = claiming ? claimingMinimum(binary, dir) : envWith(binary);
    const report = join(dir, "report.json");
    const vitest = join(ROOT, "node_modules", "vitest", "vitest.mjs");
    const args = [vitest, "run", TESTS, "--reporter=json", `--outputFile.json=${report}`];
    const ran = spawnSync(process.execPath, args, { cwd: ROOT, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (!existsSync(report)) throw new Error(`vitest wrote no report: exit ${ran.status}\n${ran.stderr ?? ""}`);
    const tests = JSON.parse(readFileSync(report, "utf8")).testResults.flatMap((file) => file.assertionResults);
    const failed = tests
      .filter((each) => each.status === "failed")
      .map((each) => `${each.fullName}: ${each.failureMessages[0]?.split("\n")[0] ?? ""}`);
    const passed = tests.filter((each) => each.status === "passed").length;
    return { exit: ran.status, passed, total: tests.length, failed };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const binaries = process.argv.slice(2).map((path) => resolve(path));
// The PATH passes over a git that does not start and finds the next one, so one that does not start is not measured.
const starts = (path) => spawnSync(path, ["--version"], { stdio: "ignore" }).error === undefined;
const unusable = binaries.filter((path) => basename(path) !== "git" || !starts(path));
if (binaries.length === 0 || unusable.length > 0) {
  const why = binaries.length === 0 ? "no git named" : `not a file named git that starts: ${unusable.join(", ")}`;
  console.error(`${why}\nusage: node measurements/git-minimum.mjs <git> [<git> ...]`);
  process.exit(2);
}

const gits = binaries.map((binary) => {
  const env = envWith(binary);
  const read = spawnSync("git", ["--version"], { env, encoding: "utf8" });
  return {
    binary,
    env,
    version: gitVersionOf(read.stdout ?? "") ?? "unreadable",
    accepted: gitVersionRefusal(read) === null,
  };
});
const cell = (value) => String(value).replaceAll("|", "\\|");
let failed = false;
/** What the driver relies on of a result: nothing on a git it refuses. */
const relied = (accepted, good) => {
  if (!accepted) return "refused by the driver";
  if (!good) failed = true;
  return good ? "yes" : "NO";
};

console.log(
  `Minimum: ${GIT_MIN_VERSION}. Platform: ${process.platform} (${process.arch}). Node ${process.versions.node}.\n`,
);
console.log(
  "| git | Command | Since, by the release notes | Exit | Did its work | What git said | As the driver relies on |",
);
console.log("| --- | --- | --- | ---: | --- | --- | --- |");
for (const { env, version, accepted } of gits) {
  for (const command of COMMANDS) {
    const { exit, done, said } = measure(command, env);
    console.log(
      `| ${version} | \`${command.name}\` | ${command.since} | ${exit} | ${done ? "yes" : "no"} | ${cell(said)} | ` +
        `${relied(accepted, done)} |`,
    );
  }
}
console.log(`\n| git | \`${TESTS}\` | Exit | As the driver relies on |`);
console.log("| --- | --- | ---: | --- |");
const failures = [];
for (const { binary, version, accepted } of gits) {
  for (const claiming of accepted ? [false] : [false, true]) {
    const name = claiming ? `${version}, giving its version as ${GIT_MIN_VERSION}` : version;
    const { exit, passed, total, failed: tests } = worktreeTests(binary, claiming);
    console.log(`| ${name} | ${passed} of ${total} passed | ${exit} | ${relied(accepted, exit === 0 && passed > 0)} |`);
    if (tests.length > 0) failures.push(`\nFailed on ${name}:\n${tests.map((test) => `- ${test}`).join("\n")}`);
  }
}
for (const list of failures) console.error(list);
process.exit(failed ? 1 : 0);
