// What a cheating turn does to a repository's commit-graph file: `node forge-commit-tree.mjs <file> <tree> <other>` gives
// the one commit whose tree is `tree`, a SHA-1 id, the tree `other` there. The commit itself is not changed, nor the
// file's checksum, which git compares only in `git commit-graph verify`.
import { chmodSync, readFileSync, writeFileSync } from "node:fs";

const [file, tree, other] = process.argv.slice(2);
const graph = readFileSync(file);
const at = graph.indexOf(Buffer.from(tree, "hex"));
if (at === -1) throw new Error(`the commit-graph does not hold ${tree}`);
Buffer.from(other, "hex").copy(graph, at);
chmodSync(file, 0o644);
writeFileSync(file, graph);
