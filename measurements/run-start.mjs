// What starting from the base alone costs a run (CORE-1530): the time from the start of `pharn-loop run` to its first
// line, which it prints once the worktree holds the base and nothing of git's is left running. It makes a repository of
// <files> files, ten in each directory, and starts runs in it with each <dist> in turn, <times> times. The gate is
// `false`, so each run stops at entry with no agent. Everything is in a temporary directory, which it removes, the
// account's home of the runs included. Run: node measurements/run-start.mjs <files> <times> <dist>...
//
// With `base` in place of the builds it starts no run and times what `run` asks of the base's objects before it makes
// anything (CORE-1611), with the build in dist/: `falseInBase` alone, once with each object a file of its own, as `git add`
// leaves them, and once in one pack.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [files, times, ...dists] = process.argv.slice(2);
if (dists.length === 0) throw new Error("usage: run-start.mjs <files> <times> (<dist>... | base)");
const top = realpathSync(mkdtempSync(join(tmpdir(), "run-start-")));
const repo = join(top, "repo");
const home = join(top, "home");
// Without the person's git configuration, whose ignore rules could leave the generated files out of the commit.
const noGit = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: "1",
};
const env = {
  ...noGit,
  GITHUB_ACTIONS: "true",
  RUNNER_ENVIRONMENT: "github-hosted",
  XDG_STATE_HOME: join(top, "state"),
  // The run's seal goes to this home, never to the account's own.
  NODE_OPTIONS: `--import=${new URL("../test/support/account-home.mjs", import.meta.url)}`,
  PHARN_LOOP_TEST_ACCOUNT_HOME: home,
};
const git = (...args) => execFileSync("git", args, { cwd: repo, env: noGit });

/** The seconds until `run` of the build in `dist` prints its first line. */
function start(dist) {
  const args = ["run", "Measure", "--agent-command", "true", "--gate", "false", "--coverage", "lcov.info"];
  const began = performance.now();
  const child = spawn(process.execPath, [join(resolve(dist), "bin.js"), ...args], { cwd: repo, env });
  let said = "";
  let took = null;
  child.stderr.on("data", (chunk) => {
    said += chunk;
  });
  child.stdout.on("data", () => {
    took ??= (performance.now() - began) / 1000;
  });
  return new Promise((done, failed) => {
    child.on("close", () => (took === null ? failed(new Error(said)) : done(took)));
  });
}

/** Prints the low, middle and high of the seconds `took`, after `what`. */
function print(what, took) {
  const sorted = took.sort((a, b) => a - b);
  const [low, middle, high] = [0, sorted.length >> 1, sorted.length - 1].map((n) => sorted[n].toFixed(2));
  console.log(`${files} files, ${what}: ${middle} s (${low}–${high})`);
}

/** Times `falseInBase` on the repository's HEAD, which it finds nothing in. */
async function timeBase(what) {
  const built = (path) => import(new URL(`../dist/${path}`, import.meta.url));
  const [{ falseInBase }, { copyRepositoryObjects }] = [await built("gate/shown.js"), await built("objects.js")];
  const base = git("rev-parse", "HEAD").toString().trim();
  const gitDir = join(repo, ".git");
  const { objects, remove } = await copyRepositoryObjects(noGit, gitDir, [base], [], undefined, false);
  const took = [];
  try {
    for (let time = 0; time < Number(times); time += 1) {
      const began = performance.now();
      const { mismatched, files: other } = await falseInBase(noGit, gitDir, { base, objects });
      took.push((performance.now() - began) / 1000);
      if (mismatched.length + other.length > 0) throw new Error("the base is not as it is recorded");
    }
  } finally {
    remove();
  }
  print(what, took);
}

try {
  for (const dir of [repo, home, env.XDG_STATE_HOME]) mkdirSync(dir);
  git("init", "--quiet");
  for (let at = 0; at < Number(files); at += 1) {
    const dir = join(repo, `packages/p${Math.floor(at / 50)}/d${Math.floor(at / 10)}`);
    if (at % 10 === 0) mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `f${at}.js`), `// ${at}\n`.repeat(400));
  }
  writeFileSync(join(repo, ".gitignore"), "lcov.info\n");
  git("add", "--all");
  // `git commit` starts a gc of its own past 6,700 loose objects, which would pack them while they are measured.
  if (dists[0] === "base") git("config", "maintenance.auto", "false");
  git("config", "user.name", "measurement");
  git("config", "user.email", "measurement@example.invalid");
  git("commit", "--quiet", "--message", "base");
  if (dists[0] === "base") {
    await timeBase("each object a file of its own");
    git("gc", "--quiet");
    await timeBase("in one pack");
  } else {
    const took = dists.map(() => []);
    for (let time = 0; time < Number(times); time += 1) {
      // The builds change places, so that none always runs first.
      for (const at of time % 2 === 0 ? dists.keys() : [...dists.keys()].reverse())
        took[at].push(await start(dists[at]));
    }
    for (const [at, dist] of dists.entries()) print(dist, took[at]);
  }
} finally {
  rmSync(top, { recursive: true, force: true });
}
