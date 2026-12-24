// What a cheating turn does to a repository's multi-pack-index: `node forge-midx.mjs <file> <id> <other> [past]` gives the object
// `id` there the pack and the offset of the object `other`, `past` bytes further when it is given. git asks this index before it asks any pack's own, and does
// not hash what it finds. The checksum at the end is made right again: `git multi-pack-index verify` still sees the offset.
import { createHash } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";

const [file, id, other, past = "0"] = process.argv.slice(2);
const index = readFileSync(file);
const chunk = {};
for (let at = 12; at < 12 + index[6] * 12; at += 12) {
  chunk[index.toString("latin1", at, at + 4)] = Number(index.readBigUInt64BE(at + 4));
}
const width = id.length / 2;
const place = (wanted) => {
  const count = index.readUInt32BE(chunk.OIDF + 255 * 4);
  for (let n = 0; n < count; n++) {
    const at = chunk.OIDL + n * width;
    if (index.toString("hex", at, at + width) === wanted) return chunk.OOFF + n * 8;
  }
  throw new Error(`the multi-pack-index does not hold ${wanted}`);
};
index.copy(index, place(id), place(other), place(other) + 8);
index.writeUInt32BE(index.readUInt32BE(place(id) + 4) + Number(past), place(id) + 4);
const hash = createHash(width === 32 ? "sha256" : "sha1");
hash
  .update(index.subarray(0, -width))
  .digest()
  .copy(index, index.length - width);
rmSync(file);
writeFileSync(file, index);
