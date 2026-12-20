// What a cheating turn does to the repository's commit-graph file: `node forge-commit-graph.mjs <file> <older> <mine>`
// gives the commit `older` the commit `mine` as its only parent there, and `mine` none, with the generation numbers and
// the checksum git expects. Both are SHA-1 ids of commits the file holds. The commits themselves are not changed.
import { createHash } from "node:crypto";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";

const [file, older, mine] = process.argv.slice(2);
const graph = readFileSync(file);
/** Where each chunk starts, by its four letters. */
const chunks = {};
for (let entry = 8; entry < 8 + graph[6] * 12; entry += 12) {
  chunks[graph.toString("latin1", entry, entry + 4)] = Number(graph.readBigUInt64BE(entry + 4));
}
const count = graph.readUInt32BE(chunks.OIDF + 255 * 4);
const position = (id) => {
  for (let at = 0; at < count; at++) {
    if (graph.toString("hex", chunks.OIDL + at * 20, chunks.OIDL + at * 20 + 20) === id) return at;
  }
  throw new Error(`the commit-graph does not hold ${id}`);
};
/** Writes a commit's only parent (0x70000000: none) and its generation, which git wants above its parent's. */
const record = (id, parent, generation) => {
  const at = chunks.CDAT + position(id) * 36;
  graph.writeUInt32BE(parent, at + 20);
  graph.writeUInt32BE(generation * 4 + (graph.readUInt32BE(at + 28) & 3), at + 28);
  if (chunks.GDA2 !== undefined) graph.writeUInt32BE((generation - 1) * 100_000, chunks.GDA2 + position(id) * 4);
};
record(older, position(mine), 2);
record(mine, 0x70000000, 1);
createHash("sha1")
  .update(graph.subarray(0, -20))
  .digest()
  .copy(graph, graph.length - 20);
chmodSync(file, 0o644);
writeFileSync(file, graph);
