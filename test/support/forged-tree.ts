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

/** Stores `content` as the loose object `id` of the repository at `dir`, whose content it is not, or which says it holds `size` bytes. */
export function forgeObject(
  { dir }: Pick<FixtureRepo, "dir">,
  id: string,
  content: Buffer | string,
  type = "blob",
  size = Buffer.byteLength(content),
): void {
  execFileSync("node", [FORGE_OBJECT, join(dir, ".git/objects"), id, type, String(size)], { input: content });
}

/**
 * Commits gen/, whose tree git wrote with zero-padded modes for directories, or with a file's mode as 100664, as trees in
 * old histories have them: git reads the same files there, and writes them under another id when it writes that tree.
 */
export function oldTree(repo: FixtureRepo, [directory, file]: [string, string]): void {
  const git = (args: string[], input?: string | Buffer): string =>
    execFileSync("git", args, { cwd: repo.dir, env: repo.env, input, encoding: "utf8" }).trim();
  const blob = git(["hash-object", "-w", "--stdin"], "x\n");
  const tree = (mode: string, name: string, id: string): string =>
    git(
      ["hash-object", "-t", "tree", "-w", "--stdin", "--literally"],
      Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(id, "hex")]),
    );
  const gen = tree(directory, "sub", tree(file, "x.txt", blob));
  const root = git(["mktree"], `${git(["ls-tree", "HEAD"])}\n040000 tree ${gen}\tgen\n`);
  git(["reset", "--quiet", "--hard", git(["commit-tree", root, "-p", "HEAD", "-m", "an old tree"])]);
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
