import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { isRunId } from "./driver/run-id.js";

// Where a run's worktree lives: `<state home>/pharn-loop/worktrees/<repository>-<key>/<run id>`, outside the developer's
// checkout and outside the git directory. Inside the checkout it would be a change in the developer's work tree; inside
// the git directory, tools that skip any path holding `/.git/`, such as Jest, would find no file in it. The state home is
// `$XDG_STATE_HOME`, or `~/.local/state`. The key is taken from the repository's git common directory, so two
// repositories with the same name do not share a directory.

/** The directory for state that outlives a process: `$XDG_STATE_HOME` when it is an absolute path, else `~/.local/state`. */
export function stateHome(env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_STATE_HOME;
  // The XDG specification says a relative path is invalid and is to be ignored.
  if (xdg !== undefined && isAbsolute(xdg)) return xdg;
  const home = env.HOME;
  if (home === undefined || !isAbsolute(home)) {
    throw new Error("no place for the run's worktree: neither XDG_STATE_HOME nor HOME is an absolute path");
  }
  return join(home, ".local", "state");
}

/** The directory that holds the worktrees of the runs of the repository whose git common directory is `commonDir`. */
export function worktreesDir(env: NodeJS.ProcessEnv, commonDir: string): string {
  const real = realPath(commonDir);
  const name = basename(real) === ".git" ? basename(dirname(real)) : basename(real);
  const key = createHash("sha1").update(real).digest("hex").slice(0, 8);
  return join(stateHome(env), "pharn-loop", "worktrees", `${safeName(name)}-${key}`);
}

/** The worktree of run `id`. */
export function worktreePath(env: NodeJS.ProcessEnv, commonDir: string, id: string): string {
  if (!isRunId(id)) throw new Error(`not a run id: ${JSON.stringify(id)}`);
  return join(worktreesDir(env, commonDir), id);
}

/** The path without symbolic links, so one repository has one key whichever way it is reached; as given when it is gone. */
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** The repository's name with every character but ASCII letters, digits, `.`, `_` and `-` made a dash, at most 40. */
function safeName(name: string): string {
  let out = "";
  for (const char of name) {
    const code = char.charCodeAt(0);
    const fits =
      char.length === 1 &&
      ((code >= 0x61 && code <= 0x7a) ||
        (code >= 0x41 && code <= 0x5a) ||
        (code >= 0x30 && code <= 0x39) ||
        char === "." ||
        char === "_" ||
        char === "-");
    out += fits ? char : "-";
  }
  out = out.slice(0, 40);
  // A name of dots alone would be `.` or `..` in the path.
  return out === "" || out.replaceAll(".", "") === "" ? "repo" : out;
}
