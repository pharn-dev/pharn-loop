// CLI tests start the built binary as a process and check its exit code and output. `pnpm test` builds first.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, expect, onTestFinished, test } from "vitest";
import { createFixtureRepo } from "../support/fixture-repo.js";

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

test("pharn-loop --help prints the usage and exits 0", () => {
  const result = pharnLoop("--help");
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Usage:");
  expect(result.stdout).toContain("pharn-loop init [--agent <agent> ...] [--force | --check]");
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
