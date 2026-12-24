import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { FixtureRepo } from "./fixture-repo.js";

/** A partial clone of a fixture repository, next to it, and what its git calls fetched. */
export interface PartialClone extends FixtureRepo {
  /** The objects of HEAD's tree the clone lacks. Fetches nothing. */
  lacks: () => string[];
  /**
   * How many times a git call with `env` started a `git fetch` since the last call of this, from git's own trace. A
   * fetch git makes for objects it lacks is one whatever number of objects it asks for.
   */
  fetches: () => number;
}

/**
 * A partial clone of `origin`, made with `how`, by default `--filter=blob:none --sparse`: that one holds the contents of
 * the files of the top directory alone. `env` has git write its trace, which `fetches` reads.
 */
export function partialClone(
  origin: FixtureRepo,
  how: readonly string[] = ["--filter=blob:none", "--sparse"],
): PartialClone {
  const top = dirname(origin.dir);
  const dir = join(top, "partial");
  const trace = join(top, "trace.json");
  origin.git("config", "uploadpack.allowFilter", "true");
  origin.git("config", "uploadpack.allowAnySHA1InWant", "true");
  origin.git("clone", "--quiet", ...how, `file://${origin.dir}`, dir);
  const git = (...args: string[]): string => origin.git("-C", dir, ...args);
  git("config", "user.name", "pharn-loop fixture");
  git("config", "user.email", "fixture@example.invalid");
  let read = 0;
  return {
    ...origin,
    dir,
    git,
    env: { ...origin.env, GIT_TRACE2_EVENT: trace },
    lacks: () =>
      git("rev-list", "--objects", "--no-object-names", "--no-walk", "--missing=print", "HEAD")
        .split("\n")
        .filter((line) => line.startsWith("?")),
    fetches: () => {
      const events = existsSync(trace) ? readFileSync(trace, "utf8").split("\n").slice(0, -1) : [];
      const added = events.slice(read).map((line) => JSON.parse(line) as { event: string; argv?: string[] });
      read = events.length;
      return added.filter(({ event, argv }) => event === "child_start" && argv?.includes("fetch") === true).length;
    },
  };
}
