import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FixtureRepo } from "./fixture-repo.js";

// The real git-lfs, for what test/support/fake-lfs.mjs does not do: its `process` filter, and the programs its own
// settings name. The tests that use it are skipped where it is not installed, but in CI, whose runners have it.

/** True where git-lfs is on the PATH, and in CI: a runner without it fails these tests instead of skipping them. */
export const GIT_LFS_HERE = process.env.CI === "true" || spawnSync("git-lfs", ["version"]).status === 0;

/**
 * Sets Git LFS up in the repository as `git lfs install --local` does, as actions/checkout does with `lfs: true`, and
 * commits `files`, which its `.gitattributes` keep in it, as pointers.
 */
export function installGitLfs(repo: FixtureRepo, files: Readonly<Record<string, string>>): void {
  repo.git("lfs", "install", "--local");
  for (const [name, content] of Object.entries(files)) writeFileSync(join(repo.dir, name), content);
  repo.git("add", "--", ...Object.keys(files));
  repo.git("commit", "--quiet", "--message", "in Git LFS");
}
