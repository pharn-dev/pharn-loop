import { join } from "node:path";
import { guardOf, type RepositoryPlaces, repositoryKey } from "./worktree-path.js";

// The seal of a run's state (CORE-1367): the digests of the state bytes pharn-loop wrote last, which `resume`, `answer`,
// `clean` and `status` check before they read anything from the state (src/driver/run-store.ts).
//
// Why: the state is under the git common directory (CONSTITUTION.md), which Claude Code's sandbox lets a Bash command
// write in a linked worktree, and a process a turn starts in a session of its own outlives the turn. Such a process
// could rewrite the gate commands, the policy, the base or the git the run names after the driver's last write.
//
// Where it is kept: `<account home>/.local/state/pharn-loop/seals/<repository>-<key>/<run id>.json`, outside the
// repository and the run's worktree, where the sandbox does not let a command write
// (measurements/claude-code-state-reach.md). The home comes from the operating system's account (`userInfo`), never from
// HOME or XDG_STATE_HOME, which an agent's project settings or direnv can set, as for the acceptance of this host
// (src/host-acceptance.ts). A place inside the repository's work trees or its git directory is refused.
//
// What it cannot stop: code that runs as the user in no sandbox, the gate commands above all, a command template, and a
// command the user's or managed settings exclude from Claude Code's sandbox, can rewrite the state and its seal both
// (docs/LIMITS.md). So can a turn whose user's or managed settings let the sandbox write the seals' directory, since
// Claude Code adds those entries to the adapter's, and an MCP server a deployed managed-mcp.json names, which Claude
// Code starts outside the sandbox. `--sandbox` (CORE-735) is what closes that.

/** The directory of the seals of the runs of the repository whose git common directory is `commonDir`, under `home`. */
export function sealsDir(home: string, commonDir: string): string {
  return join(home, ".local", "state", "pharn-loop", "seals", repositoryKey(commonDir));
}

/**
 * What a person can do when the account's home cannot hold the seals: in a container or a CI job, a user given by a
 * numeric id alone has no home the system names, and HOME is not read.
 */
export const SEAL_HOME_ADVICE =
  "pharn-loop keeps them in the home the system names for this account, never in HOME: run it as a user with an " +
  "entry in the system's account database and a home it can write, in a container or a CI job too";

/**
 * Where the seals of the repository's runs are kept, or why they cannot be: the system names no home directory for
 * the account, or the place is inside the repository's work trees or its git directory. Creates nothing.
 */
export function sealPlace(home: string | null, places: RepositoryPlaces): { dir: string } | { why: string } {
  if (home === null) return { why: `the system names no home directory for this account; ${SEAL_HOME_ADVICE}` };
  let dir: string;
  let inside: ReturnType<typeof guardOf>;
  try {
    dir = sealsDir(home, places.gitDir);
    inside = guardOf(dir, places);
  } catch (error) {
    return { why: `cannot read where it goes: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (inside !== null) return { why: `its place ${dir} is inside ${inside.label} ${inside.dir}` };
  return { dir };
}
