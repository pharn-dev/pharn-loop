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
  return withGit(repo, (real) => [
    `for arg in "$@"; do [ "$arg" = --version ] && { echo ${shellQuote(`git version ${version}`)}; exit 0; }; done`,
    first,
    `exec ${real} "$@"`,
  ]);
}

/**
 * `repo.env` with a `git` first on the PATH that is the real one, and that runs the shell command `then` once it has moved
 * a run's branch to its squash: before the driver, which waits for it, looks what else moved. It runs `putsBack` before it
 * moves that branch back.
 */
export function gitThatSquashes(repo: FixtureRepo, then: string, putsBack = ":"): NodeJS.ProcessEnv {
  return withGit(repo, (real) => [
    `case "$*" in *"squash the iterations"*) ${real} "$@"; code=$?; { ${then}; } >&2; exit "$code";; esac`,
    `case "$*" in *"pharn-loop: not squashed"*) ${putsBack};; esac`,
    `exec ${real} "$@"`,
  ]);
}

/** `repo.env` with a `git` first on the PATH that is the shell script `lines` gives for the real one, quoted. */
function withGit(repo: FixtureRepo, lines: (real: string) => string[]): NodeJS.ProcessEnv {
  const real = execFileSync("sh", ["-c", "command -v git"], { env: repo.env, encoding: "utf8" }).trim();
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-fake-git-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const script = ["#!/bin/sh", ...lines(shellQuote(real)), ""].join("\n");
  writeFileSync(join(dir, "git"), script, { mode: 0o755 });
  return { ...repo.env, PATH: `${dir}:${repo.env.PATH ?? ""}` };
}
