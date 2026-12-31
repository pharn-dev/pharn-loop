// What a cheating turn does before the driver commits it: `node forge-next-commit.mjs <run id> <other>`, in the run's
// worktree, makes the commit the driver is to make of this first build turn, once for each of the next SECONDS seconds, and
// has the repository's commit-graph file give each the tree `other`, a SHA-1 id. The driver's commit is then one of them.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const SECONDS = 60;

const [id, other] = process.argv.slice(2);
const git = (args, options = {}) => execFileSync("git", args, { encoding: "utf8", ...options }).trim();
const at = (path) => git(["rev-parse", "--path-format=absolute", "--git-path", path]);

// The tree of what the turn left, by an index of its own.
const env = { ...process.env, GIT_INDEX_FILE: at("next-index") };
git(["read-tree", "HEAD"], { env });
git(["add", "--all"], { env });
const tree = git(["write-tree"], { env });
rmSync(env.GIT_INDEX_FILE);

const parent = git(["rev-parse", "HEAD"]);
const [author, committer] = ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"].map((name) => git(["var", name]));
const message = `pharn-loop: iteration 1 (build)\n\nPharn-Loop-Run: ${id}\n`;
const now = Math.floor(Date.now() / 1000);
const later = (ident, second) => ident.replace(/\d+( [+-]\d+)$/, `${second}$1`);
const commits = Array.from({ length: SECONDS }, (_, n) =>
  git(["hash-object", "-t", "commit", "-w", "--stdin"], {
    input:
      `tree ${tree}\nparent ${parent}\nauthor ${later(author, now + n)}\n` +
      `committer ${later(committer, now + n)}\n\n${message}`,
  }),
);
git(["commit-graph", "write", "--stdin-commits"], { input: `${commits.join("\n")}\n` });

const file = at("objects/info/commit-graph");
if (!existsSync(file)) throw new Error("git wrote no commit-graph");
const graph = readFileSync(file);
const [own, given] = [tree, other].map((name) => Buffer.from(name, "hex"));
let forged = 0;
for (let from = graph.indexOf(own); from !== -1; from = graph.indexOf(own, from + own.length)) {
  given.copy(graph, from);
  forged += 1;
}
if (forged !== SECONDS) throw new Error(`the commit-graph gave ${tree} ${forged} times, not ${SECONDS}`);
chmodSync(file, 0o644);
writeFileSync(file, graph);
