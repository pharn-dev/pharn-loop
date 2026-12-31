import { gitVersionOf } from "../../src/git.js";
import type { FixtureRepo } from "./fixture-repo.js";

/** True when the git of `repo` is 2.`minor` or later. */
export function isGitSince(repo: FixtureRepo, minor: number): boolean {
  const [major = 0, own = 0] = (gitVersionOf(repo.git("--version")) ?? "").split(".").map(Number);
  return major > 2 || (major === 2 && own >= minor);
}
