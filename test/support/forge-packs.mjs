// What a cheating turn does to the repository's packs: `node forge-packs.mjs <also> <anchors> <id>=<source>...`, run in
// the run's worktree. git reads an object by the id a pack's index gives it and does not hash it, and a git process
// looks first in the newest pack, then first in the pack that last held an object it read. So with one id in two packs,
// one copy with other content, which copy a git process gets depends on what it read before. This writes two packs:
// - the true one: every object of the repository's refs, and the objects `also`, each under its own id;
// - the forged one: for each `<id>=<source>`, the content of the tree or blob `source` under `id`.
// With `anchors` `-`, the forged one is the newer: a git that reads `id` first gets the forged copy, and pack-objects,
// which reads the commit's trees first when it copies a commit, the true one. With `anchors`, objects of the repository,
// the forged one is the older, holds them and every tree of HEAD's commit too, each under its own id, and the true one
// lacks the anchors: a git that reads an anchor before `id` gets the forged copy, and one that reads a blob between the
// two, as pack-objects does, the true one. `also` and `anchors` are ids with a comma between them; `also` may be `-`.
// Loose copies of all of them are removed.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";

const [also, anchors, ...forged] = process.argv.slice(2);
const git = (args, input) => execFileSync("git", args, { input, maxBuffer: 1 << 28 });
const text = (...args) => git(args).toString().trim();
const objects = join(text("rev-parse", "--path-format=absolute", "--git-common-dir"), "objects");
const packs = join(objects, "pack");
const ids = (list) => (list === "-" ? [] : list.split(","));
const old = ids(anchors);
const listed = (...of) => text("rev-list", "--objects", "--no-object-names", ...of).split("\n");
const all = new Set([...listed("--all", "HEAD"), ...ids(also)]);
const trees = ["rev-list", "--objects", "--no-object-names", "--no-walk", "--filter=blob:none", "HEAD"];
const beside = old.length === 0 ? [] : [...old, ...text(...trees).split("\n")];

// The forged pack, as entries of an id, a type and the content stored under it.
const renamed = new Map(forged.map((pair) => pair.split("=")));
const entries = [...new Set([...beside, ...renamed.keys()])].map((id) => {
  const source = renamed.get(id) ?? id;
  const type = text("cat-file", "-t", source);
  return { id, type, content: git(["cat-file", type, source]) };
});
const sha = (bytes) => createHash("sha1").update(bytes).digest();
const u32 = (n) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(n >>> 0);
  return bytes;
};
const TYPES = { commit: 1, tree: 2, blob: 3 };
const parts = [Buffer.from("PACK"), u32(2), u32(entries.length)];
let offset = 12;
const index = [];
for (const { id, type, content } of entries) {
  const head = [(TYPES[type] << 4) | (content.length & 15)];
  for (let left = Math.floor(content.length / 16); left > 0; left = Math.floor(left / 128)) {
    head[head.length - 1] |= 0x80;
    head.push(left & 0x7f);
  }
  const entry = Buffer.concat([Buffer.from(head), deflateSync(content)]);
  index.push({ name: Buffer.from(id, "hex"), crc: u32(crc32(entry)), offset: u32(offset) });
  parts.push(entry);
  offset += entry.length;
}
const body = Buffer.concat(parts);
const trailer = sha(body);
index.sort((a, b) => Buffer.compare(a.name, b.name));
const names = Buffer.concat([
  Buffer.from([0xff, 0x74, 0x4f, 0x63]),
  u32(2),
  ...Array.from({ length: 256 }, (_, byte) => u32(index.filter(({ name }) => name[0] <= byte).length)),
  ...index.map(({ name }) => name),
  ...index.map(({ crc }) => crc),
  ...index.map((entry) => entry.offset),
  trailer,
]);

// Both packs are made before anything is removed.
const scratch = mkdtempSync(join(tmpdir(), "forge-packs-"));
const before = readdirSync(packs);
const fresh = git(
  ["pack-objects", "-q", join(scratch, "pack")],
  `${[...all].filter((id) => !old.includes(id)).join("\n")}\n`,
)
  .toString()
  .trim();
for (const file of before) rmSync(join(packs, file), { force: true });
for (const end of ["pack", "idx"]) {
  writeFileSync(join(packs, `pack-${fresh}.${end}`), readFileSync(join(scratch, `pack-${fresh}.${end}`)));
}
const other = join(packs, `pack-${trailer.toString("hex")}`);
writeFileSync(`${other}.pack`, Buffer.concat([body, trailer]));
writeFileSync(`${other}.idx`, Buffer.concat([names, sha(names)]));
const year = 365 * 24 * 3600;
const time = Date.now() / 1000 + (old.length === 0 ? year : -year);
for (const end of ["pack", "idx"]) utimesSync(`${other}.${end}`, time, time);
for (const id of new Set([...all, ...entries.map((entry) => entry.id)])) {
  rmSync(join(objects, id.slice(0, 2), id.slice(2)), { force: true });
}
rmSync(scratch, { recursive: true, force: true });
