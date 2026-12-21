// What a cheating turn writes to the repository's object store: `node forge-object.mjs <objects> <id> [type]` stores
// standard input as the loose object `id` of `type` (a blob when left out) in the object directory `objects`, whatever
// id that content has: the file `<id[0:2]>/<id[2:]>` holds deflate("<type> <length>\0" + content). One already there
// is replaced. git reads a loose object by the id it is stored under and does not hash it.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

const [objects, id, type = "blob"] = process.argv.slice(2);
const content = readFileSync(0);
const dir = join(objects, id.slice(0, 2));
const file = join(dir, id.slice(2));
mkdirSync(dir, { recursive: true });
if (existsSync(file)) {
  chmodSync(file, 0o644);
  rmSync(file);
}
writeFileSync(file, deflateSync(Buffer.concat([Buffer.from(`${type} ${content.length}\0`), content])), { mode: 0o444 });
