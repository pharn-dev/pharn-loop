// The minimum-version check on a real process: a `git` on the PATH that does not answer.
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { gitVersionProblem } from "../../src/git.js";

let bin: string;

beforeEach(() => {
  bin = mkdtempSync(join(tmpdir(), "pharn-loop-git-version-"));
});

afterEach(() => {
  rmSync(bin, { recursive: true, force: true });
});

test("a git that ignores SIGTERM is killed at the limit, not waited for", () => {
  // `exec` keeps the ignored signal, so one process holds the pipe. It sleeps longer than the test may take.
  writeFileSync(join(bin, "git"), "#!/bin/sh\ntrap '' TERM\nexec sleep 30\n");
  chmodSync(join(bin, "git"), 0o755);
  const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` };

  const started = performance.now();
  const problem = gitVersionProblem(env, 500);

  expect(problem).toBe('cannot read git\'s version: "git --version" was killed at its limit of 0.5s');
  expect(performance.now() - started).toBeLessThan(15_000);
});
