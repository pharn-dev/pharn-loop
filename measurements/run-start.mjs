// What starting from the base alone costs a run (CORE-1530): the time from the start of `pharn-loop run` to its first
// line, which it prints once the worktree holds the base and nothing of git's is left running. It makes a repository of
// <files> files, ten in each directory, and starts runs in it with each <dist> in turn, <times> times. The gate is
// `false`, so each run stops at entry with no agent. Everything is in a temporary directory, which it removes, the
// account's home of the runs included. Run: node measurements/run-start.mjs <files> <times> <dist>...
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [files, times, ...dists] = process.argv.slice(2);
if (dists.length === 0) throw new Error("usage: run-start.mjs <files> <times> <dist>...");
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
  git("config", "user.name", "measurement");
  git("config", "user.email", "measurement@example.invalid");
  git("commit", "--quiet", "--message", "base");
  const took = dists.map(() => []);
  for (let time = 0; time < Number(times); time += 1) {
    // The builds change places, so that none always runs first.
    for (const at of time % 2 === 0 ? dists.keys() : [...dists.keys()].reverse()) took[at].push(await start(dists[at]));
  }
  for (const [at, dist] of dists.entries()) {
    const [low, middle, high] = [0, took[at].length >> 1, took[at].length - 1].map((n) =>
      took[at].sort((a, b) => a - b)[n].toFixed(2),
    );
    console.log(`${files} files, ${dist}: ${middle} s (${low}–${high})`);
  }
} finally {
  rmSync(top, { recursive: true, force: true });
}
