// CLI tests start the built binary as a process and check its exit code and output. `pnpm test` builds first.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { beforeAll, expect, test } from "vitest";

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
  expect(result.stderr).toBe("");
});

test("pharn-loop with an unknown option exits 2 and writes only to stderr", () => {
  const result = pharnLoop("--nope");
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Unknown option '--nope'");
});

// `run -` reads the task from the process's own standard input: here an empty one, so the run stops before git is asked
// anything, and the binary does not wait for more.
test("pharn-loop run - reads standard input, and an empty one is a usage error", () => {
  const result = spawnSync(process.execPath, [BIN, "run", "-", "--agent-command", "true"], {
    encoding: "utf8",
    input: " \n",
    cwd: tmpdir(),
    timeout: 30_000,
  });
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("pharn-loop: run needs a task: standard input holds none\n");
});

test("pharn-loop run - refuses standard input that is not UTF-8 text", () => {
  const result = spawnSync(process.execPath, [BIN, "run", "-", "--agent-command", "true"], {
    encoding: "utf8",
    input: Buffer.from([0x66, 0xff]),
    cwd: tmpdir(),
    timeout: 30_000,
  });
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("pharn-loop: the task from standard input is not UTF-8 text\n");
});
