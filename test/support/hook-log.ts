import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FixtureRepo } from "./fixture-repo.js";

/** The hooks a git call of a run could run: of the index, a checkout, a ref, a commit and its message, maintenance. */
export const HOOK_EVENTS = [
  "post-index-change",
  "post-checkout",
  "reference-transaction",
  "pre-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-auto-gc",
  "post-rewrite",
] as const;

/**
 * The names of the configuration's hooks: a plain one, one with a dot, one with "=", which `git -c` would cut, and the
 * empty one, `[hook ""]`.
 */
export const CONFIG_HOOK_NAMES = ["log", "my.dotted", "a=b", ""] as const;

export interface HookLog {
  /** The lines the hooks wrote: "<event> <index>" from `.git/hooks`, "config <name>" from the configuration. */
  lines: () => string[];
  /** True when this git runs a hook its configuration names (git 2.54 and later). */
  configHooks: boolean;
  /** The mode and bytes of the configuration and of every hook file, to compare before and after. */
  files: () => Record<string, string>;
}

/**
 * Installs in `repo` a hook for each of HOOK_EVENTS in `.git/hooks`, and in its configuration a hook for each of
 * CONFIG_HOOK_NAMES on every event. Each appends a line to a log next to the repository, outside it, and succeeds.
 */
export function logHooks(repo: FixtureRepo): HookLog {
  const log = join(repo.stateHome, "hooks.log");
  const hooks = join(repo.dir, ".git", "hooks");
  mkdirSync(hooks, { recursive: true });
  for (const event of HOOK_EVENTS) {
    writeFileSync(join(hooks, event), `#!/bin/sh\necho "${event} \${GIT_INDEX_FILE:-index}" >> '${log}'\n`);
    chmodSync(join(hooks, event), 0o755);
  }
  for (const name of CONFIG_HOOK_NAMES) {
    // git appends the hook's arguments to the command: `:` takes them.
    repo.git("config", `hook.${name}.command`, `echo "config ${name}" >> '${log}' && :`);
    for (const event of HOOK_EVENTS) repo.git("config", "--add", `hook.${name}.event`, event);
  }
  const listed = spawnSync("git", ["hook", "list", "post-index-change"], {
    cwd: repo.dir,
    env: repo.env,
    encoding: "utf8",
  });
  const files = [join(repo.dir, ".git", "config"), ...HOOK_EVENTS.map((event) => join(hooks, event))];
  return {
    lines: () =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .split("\n")
            .filter((line) => line !== "")
        : [],
    configHooks: listed.status === 0 && listed.stdout.includes("my.dotted"),
    files: () =>
      Object.fromEntries(files.map((file) => [file, `${statSync(file).mode} ${readFileSync(file, "utf8")}`])),
  };
}
