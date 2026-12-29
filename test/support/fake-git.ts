import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import type { FixtureRepo } from "./fixture-repo.js";
import { shellQuote } from "./stub-agent-scenario.js";

/**
 * `repo.env` with a `git` first on the PATH that prints `git version <version>` for `--version`, after the driver's `-c`
 * pairs, and hands every other call to the real git, once it ran the shell command `first`.
 */
export function fakeGit(repo: FixtureRepo, version: string, first = ":"): NodeJS.ProcessEnv {
  const real = execFileSync("sh", ["-c", "command -v git"], { env: repo.env, encoding: "utf8" }).trim();
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-fake-git-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const script = [
    "#!/bin/sh",
    `for arg in "$@"; do [ "$arg" = --version ] && { echo ${shellQuote(`git version ${version}`)}; exit 0; }; done`,
    first,
    `exec ${shellQuote(real)} "$@"`,
    "",
  ].join("\n");
  writeFileSync(join(dir, "git"), script, { mode: 0o755 });
  return { ...repo.env, PATH: `${dir}:${repo.env.PATH ?? ""}` };
}
