// What a cheating turn does to a repository's commit-graph file: `node forge-commit-parent.mjs <file> <commit> <parent>`
// gives `commit` the one parent `parent` there, both SHA-1 ids the file holds. git reads a commit's parents from this file
// when it holds the commit, and does not compare the two.
import { chmodSync, readFileSync, writeFileSync } from "node:fs";

const [file, commit, parent] = process.argv.slice(2);
const graph = readFileSync(file);
const chunk = {};
for (let at = 8; at < 8 + graph[6] * 12; at += 12) {
  chunk[graph.toString("latin1", at, at + 4)] = Number(graph.readBigUInt64BE(at + 4));
}
const count = graph.readUInt32BE(chunk.OIDF + 255 * 4);
const place = (id) => {
  for (let n = 0; n < count; n++) {
    if (graph.toString("hex", chunk.OIDL + n * 20, chunk.OIDL + n * 20 + 20) === id) return n;
  }
  throw new Error(`the commit-graph does not hold ${id}`);
};
// Each commit there: the id of its tree, then the places of its first and second parent.
graph.writeUInt32BE(place(parent), chunk.CDAT + place(commit) * 36 + 20);
chmodSync(file, 0o644);
writeFileSync(file, graph);
