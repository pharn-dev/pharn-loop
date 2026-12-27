import { mkdirSync, writeFileSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { passOverRepository } from "../../src/git.js";
import { findRepository, placesOf } from "../../src/repository.js";
import type { FixtureRepo } from "./fixture-repo.js";

/**
 * The environment of a command that npx started in the checkout of `repo`, once the command line has found the repository:
 * the checkout's node_modules/.bin is first on the PATH. `writeTool` writes a program there, or in another project's, that
 * exits with `code`. `pnpm exec vitest` puts a relative entry on the PATH, which leads into a step's own directory: none is
 * kept.
 */
export function startedByNpx(repo: FixtureRepo): {
  env: NodeJS.ProcessEnv;
  writeTool: (project: string, name: string, code: number) => void;
} {
  const kept = (repo.env.PATH ?? "").split(delimiter).filter(isAbsolute);
  const env = { ...repo.env, PATH: [join(repo.dir, "node_modules/.bin"), ...kept].join(delimiter) };
  passOverRepository(env, placesOf(findRepository(repo.dir, env)));
  const writeTool = (project: string, name: string, code: number): void => {
    const bin = join(project, "node_modules/.bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, name), `#!/bin/sh\nexit ${code}\n`, { mode: 0o755 });
  };
  return { env, writeTool };
}
