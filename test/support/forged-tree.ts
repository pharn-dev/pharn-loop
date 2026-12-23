import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FixtureRepo } from "./fixture-repo.js";

const FORGE_OBJECT = fileURLToPath(new URL("./forge-object.mjs", import.meta.url));

/** A file of a tree: its content, and its mode when not 100644. */
export interface Forged {
  content: string;
  mode?: "100755" | "120000";
}

/** Stores `content` as the loose object `id` of `repo`, whose content it is not. */
export function forgeObject(repo: FixtureRepo, id: string, content: Buffer | string, type = "blob"): void {
  execFileSync("node", [FORGE_OBJECT, join(repo.dir, ".git/objects"), id, type], { input: content });
}

/**
 * Stores another tree under the id of HEAD's directory `dir` in `repo`, as a turn of an earlier run can: with `files` in
 * place of its own of those names, null for one left out. The true tree is gone. Returns the id.
 */
export function forgeTree(repo: FixtureRepo, dir: string, files: Readonly<Record<string, Forged | null>>): string {
  const git = (args: string[], input = ""): Buffer =>
    execFileSync("git", args, { cwd: repo.dir, env: repo.env, input, stdio: ["pipe", "pipe", "inherit"] });
  const id = git(["rev-parse", `HEAD:${dir}`])
    .toString()
    .trim();
  const own = git(["ls-tree", id]).toString().split("\n").slice(0, -1);
  const kept = own.filter((entry) => !Object.hasOwn(files, entry.slice(entry.indexOf("\t") + 1)));
  const added = Object.entries(files).flatMap(([name, file]) => {
    if (file === null) return [];
    const blob = git(["hash-object", "-w", "--stdin"], file.content).toString().trim();
    return [`${file.mode ?? "100644"} blob ${blob}\t${name}`];
  });
  const shown = git(["mktree"], `${[...kept, ...added].join("\n")}\n`)
    .toString()
    .trim();
  forgeObject(repo, id, git(["cat-file", "tree", shown]), "tree");
  return id;
}
