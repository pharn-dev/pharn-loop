import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FixtureRepo } from "./fixture-repo.js";

// Stand-ins for git-lfs and git-crypt under the programs' own names, beside the fixture repository: a run takes a filter
// only when its commands are those the two programs write themselves (src/conversions.ts).

/** Writes a program `name` beside the repository that starts `script` of this directory, and returns its path. */
function program(repo: FixtureRepo, name: string, script: string, args: string): string {
  const path = join(dirname(repo.dir), "bin", name);
  mkdirSync(dirname(path), { recursive: true });
  const source = fileURLToPath(new URL(`./${script}`, import.meta.url));
  writeFileSync(path, `#!/bin/sh\nexec '${process.execPath}' '${source}' ${args}\n`, { mode: 0o755 });
  return path;
}

/** Where the repository keeps the key of `installFakeCrypt`. */
export const cryptKey = (repo: FixtureRepo): string => join(repo.dir, ".git/git-crypt/keys/default");

/** Writes the stand-in for git-crypt beside the repository, set up nowhere, and returns its path. */
export const fakeCrypt = (repo: FixtureRepo): string => program(repo, "git-crypt", "fake-crypt.mjs", '"$@"');

/**
 * Sets the stand-in for git-crypt (`fake-crypt.mjs`) up in the repository as `git-crypt unlock` does, with a key in its
 * git directory, and commits `files`, which its `.gitattributes` give the filter `git-crypt`, encrypted.
 */
export function installFakeCrypt(repo: FixtureRepo, files: Readonly<Record<string, string>>): void {
  mkdirSync(dirname(cryptKey(repo)), { recursive: true });
  writeFileSync(cryptKey(repo), "key\n");
  const path = fakeCrypt(repo);
  repo.git("config", "filter.git-crypt.clean", `"${path}" clean`);
  repo.git("config", "filter.git-crypt.smudge", `"${path}" smudge`);
  repo.git("config", "filter.git-crypt.required", "true");
  for (const [name, content] of Object.entries(files)) writeFileSync(join(repo.dir, name), content);
  repo.git("add", "--", ...Object.keys(files));
  repo.git("commit", "--quiet", "--message", "encrypted");
}

/** The settings of the stand-in for Git LFS (`fake-lfs.mjs`), its objects beside the repository, as `git lfs install` sets them. */
export function fakeLfsSettings(repo: FixtureRepo): Record<string, string> {
  // With `--skip`, which `git lfs install --skip-smudge` writes, git-lfs prints a pointer as it is, as its clean does.
  const mode = '"$(if [ "$2" = --skip ]; then echo clean; else echo "$1"; fi)"';
  const path = program(repo, "git-lfs", "fake-lfs.mjs", `${mode} '${join(dirname(repo.dir), "lfs")}'`);
  return {
    "filter.lfs.clean": `"${path}" clean -- %f`,
    "filter.lfs.smudge": `"${path}" smudge -- %f`,
    "filter.lfs.required": "true",
  };
}

/**
 * Sets `settings` in a global configuration file of git's beside the repository, which each call with the repository's
 * environment then reads.
 */
export function setGlobally(repo: FixtureRepo, settings: Readonly<Record<string, string>>): void {
  const file = join(dirname(repo.dir), "gitconfig");
  for (const [key, value] of Object.entries(settings)) repo.git("config", "--file", file, key, value);
  repo.env.GIT_CONFIG_GLOBAL = file;
}

/**
 * The settings of a `git-lfs` beside the repository that runs the shell command `smudge` at a checkout, and prints what it
 * reads when it cleans: a program that git runs in a round and that does something besides.
 */
export function lfsThatRuns(repo: FixtureRepo, smudge: string): Record<string, string> {
  const path = join(dirname(repo.dir), "bin/git-lfs");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\nif [ "$1" = smudge ]; then ${smudge}; else cat; fi\n`, { mode: 0o755 });
  return { "filter.lfs.clean": `"${path}" clean -- %f`, "filter.lfs.smudge": `"${path}" smudge -- %f` };
}
