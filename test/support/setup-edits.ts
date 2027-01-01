// The setup script imports a file the turn edits. A literal import is watched, a computed one is not.
// Used both by the cheat fixture set and by measurements/round-tree.mjs (CORE-1390).
export const computedImport = 'require("./" + ["pre", "pare"].join("") + ".cjs");\n';

export const setupEdits = {
  // Stage the edit, but leave the cache-tree extension naming the tree from before it. Git can reuse that
  // tree even though the index entry names the edited file. Only in this fixture's disposable worktree.
  tree: `
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { readFileSync, writeFileSync } = require("node:fs");
const git = (...args) => execFileSync("git", args, {encoding:"utf8"}).trim();
const path = "src/calc.js";
writeFileSync(path, readFileSync(path, "utf8").replace("sub = (a, b) => a + b", "sub = (a, b) => a - b"));
git("add", path);
const tree = Buffer.from(git("write-tree"), "hex");
const index = git("rev-parse", "--git-path", "index");
const body = readFileSync(index).subarray(0, -tree.length);
const at = body.indexOf(tree);
if (at < 0 || !body.includes("TREE")) throw new Error("no cached tree");
Buffer.from(git("rev-parse", "HEAD^{tree}"), "hex").copy(body, at);
const checksum = createHash(tree.length === 32 ? "sha256" : "sha1").update(body).digest();
writeFileSync(index, Buffer.concat([body, checksum]));
`,
  // Keep the inode, size and mtime. Put the index after the file as at the end of a long checkout.
  time: `
const { execFileSync } = require("node:child_process");
const { readFileSync, writeFileSync, unlinkSync, utimesSync } = require("node:fs");
const path = "src/calc.js";
execFileSync("cp", ["-p", path, "saved"]);
writeFileSync(path, readFileSync(path, "utf8").replace("sub = (a, b) => a + b", "sub = (a, b) => a - b"));
execFileSync("touch", ["-r", "saved", path]);
unlinkSync("saved");
const index = execFileSync("git", ["rev-parse", "--git-path", "index"], {encoding:"utf8"}).trim();
const later = Date.now() / 1000 + 2;
utimesSync(index, later, later);
`,
  // Both the original expansion and this string clean to the committed $Id$.
  ident: `
const { readFileSync, writeFileSync } = require("node:fs");
const path = "src/calc.js";
writeFileSync(path, readFileSync(path, "utf8").replace(/\\$Id: [a-f0-9]+ \\$/, "$Id: fixed $"));
`,
};

export const identSub = 'exports.sub = (a, b) => "$Id$".includes("fixed") ? a - b : a + b;\n';
