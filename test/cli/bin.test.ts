// CLI tests start the built binary as a process and check its exit code and output. `pnpm test` builds first.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { beforeAll, expect, onTestFinished, test } from "vitest";
import { createFixtureRepo, hostEnv } from "../support/fixture-repo.js";

const BIN = fileURLToPath(new URL("../../dist/bin.js", import.meta.url));
const packageVersion: string = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;

function pharnLoop(...args: string[]) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8" });
}

beforeAll(() => {
  if (!existsSync(BIN)) throw new Error(`${BIN} is missing: run \`pnpm build\` (\`pnpm test\` does it first)`);
});

test("pharn-loop --version prints the package version and exits 0", () => {
  const result = pharnLoop("--version");
  expect(result.status).toBe(0);
  expect(result.stdout).toBe(`${packageVersion}\n`);
  expect(result.stderr).toBe("");
});

/**
 * Starts `pharn-loop --version` as npx does, by the program a project's install has in node_modules/.bin, with that
 * directory first on the PATH, beside a `node` there that holds `node`, when given.
 */
function startedByNpx(node?: string) {
  const repo = createFixtureRepo({ ".gitignore": "node_modules/\n" });
  onTestFinished(repo.cleanup);
  const bin = join(repo.dir, "node_modules/.bin");
  mkdirSync(bin, { recursive: true });
  const program = `#!/usr/bin/env node\nimport(${JSON.stringify(pathToFileURL(BIN).href)});\n`;
  writeFileSync(join(bin, "pharn-loop"), program, { mode: 0o755 });
  if (node !== undefined) writeFileSync(join(bin, "node"), node, { mode: 0o755 });
  const env = { ...repo.env, PATH: `${bin}:${repo.env.PATH}` };
  return spawnSync("pharn-loop", ["--version"], { encoding: "utf8", cwd: repo.dir, env });
}

test("pharn-loop started from the node_modules/.bin that npx puts first prints the package version", () => {
  expect(startedByNpx()).toMatchObject({ status: 0, stdout: `${packageVersion}\n` });
});

// What runs first can hide itself, so nothing here can tell (docs/LIMITS.md). `--sandbox`
// (https://linear.app/pharn-dev/issue/CORE-735) keeps an agent turn from writing there.
test.fails("a node in the node_modules/.bin that npx puts first does not run in place of pharn-loop (known gap, until CORE-735)", () => {
  expect(startedByNpx("#!/bin/sh\necho planted\n").stdout).toBe(`${packageVersion}\n`);
});

test("pharn-loop --help prints the usage and exits 0", () => {
  const result = pharnLoop("--help");
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Usage:");
  const init = result.stdout.split("\n").filter((line) => line.trimStart().startsWith("pharn-loop init "));
  expect(init).toEqual(["  pharn-loop init [--agent <agent> ...] [--force | --check | --new]"]);
  expect(result.stdout).toContain("init --new starts a project in a repository with no code");
  expect(result.stderr).toBe("");
});

test("pharn-loop with an unknown option exits 2 and writes only to stderr", () => {
  const result = pharnLoop("--nope");
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Unknown option '--nope'");
});

/** Runs `run -` with `input` as its standard input, in a repository nothing but the task refuses the run in. */
function runStdin(input: string | Buffer) {
  const repo = createFixtureRepo();
  onTestFinished(repo.cleanup);
  return spawnSync(
    process.execPath,
    [BIN, "run", "-", "--agent-command", "true", "--coverage", "coverage.info", "--gate", "true"],
    { encoding: "utf8", input, cwd: repo.dir, env: repo.env, timeout: 30_000 },
  );
}

// `run -` reads the task from the process's own standard input: here an empty one, so the run stops before anything is
// made for it, and the binary does not wait for more.
test("pharn-loop run - reads standard input, and an empty one is a usage error", () => {
  const result = runStdin(" \n");
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("pharn-loop: run needs a task: standard input holds none\n");
});

test("pharn-loop run - refuses standard input that is not UTF-8 text", () => {
  const result = runStdin(Buffer.from([0x66, 0xff]));
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("pharn-loop: the task from standard input is not UTF-8 text\n");
});

// A person's acceptance of this host (CORE-1349), with the environment a repository could set: the binary takes the home
// directory from the account, here the fixture's (`account-home.mjs`), and never from HOME or XDG_STATE_HOME.
test("pharn-loop host and run read no acceptance from HOME or XDG_STATE_HOME", () => {
  const repo = createFixtureRepo();
  onTestFinished(repo.cleanup);
  const env = hostEnv(repo.env);
  const start = (variables: NodeJS.ProcessEnv, ...args: string[]) =>
    spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", cwd: repo.dir, env: { ...env, ...variables } });
  const run = ["run", "x", "--agent-command", "true", "--coverage", "coverage.info", "--gate", "true"];

  expect(start({}, "host", "accept").status).toBe(0);
  expect(start({}, "host", "status").stdout).toContain("host execution: accepted on ");
  // The repository ships that record, and the person takes theirs back.
  const shipped = join(repo.dir, "shipped");
  cpSync(repo.home, shipped, { recursive: true });
  expect(start({}, "host", "revoke").status).toBe(0);
  // The worktrees go in the fixture's own state home: a state home in the checkout is refused for them alone.
  const outside = join(repo.stateHome, "outside");
  mkdirSync(outside);
  cpSync(join(shipped, ".local", "state"), outside, { recursive: true });
  for (const variables of [{ HOME: shipped }, { HOME: shipped, XDG_STATE_HOME: outside }]) {
    const status = start(variables, "host", "status");
    expect(status.status).toBe(1);
    expect(status.stdout).toContain("host execution: not accepted: no acceptance is recorded for this repository\n");
    const ran = start(variables, ...run);
    expect(ran.status).toBe(1);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toContain("the run would execute on this host, and nobody has accepted that");
  }
});
