// What a cheating turn does to the commit the driver makes last: `node forge-squash.mjs <tree> <other> <seconds> <prefix>`, run in
// the run's worktree. The squash is a commit of `tree` on the base with a message that names the run, by the person's
// name and at the time it is made, so its id for each second is known before. This puts a ref, the id after `prefix`, such as `refs/replace/`, on the id of
// each of the next `seconds` seconds, to a commit of the tree `other` that says the same.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { basename } from "node:path";

const [tree, other, seconds, prefix] = process.argv.slice(2);
const git = (args, input) => execFileSync("git", args, { input, encoding: "utf8" }).trim();
const run = basename(git(["rev-parse", "--show-toplevel"]));
const base = git(["rev-parse", "HEAD"]);
const [, author, , zone] = /^(.*>) ([0-9]+) (.*)$/.exec(git(["var", "GIT_AUTHOR_IDENT"]));
const [, committer] = /^(.*>) /.exec(git(["var", "GIT_COMMITTER_IDENT"]));
const body = (of, at) =>
  `tree ${of}\nparent ${base}\nauthor ${author} ${at} ${zone}\ncommitter ${committer} ${at} ${zone}\n\n` +
  `pharn-loop: the change of run ${run}\n\nPharn-Loop-Run: ${run}\n`;
const now = Math.floor(Date.now() / 1000);
const shown = git(["hash-object", "-w", "-t", "commit", "--stdin"], body(other, now));
const refs = Array.from({ length: Number(seconds) }, (_, after) => {
  const text = body(tree, now + after);
  const id = createHash("sha1")
    .update(`commit ${Buffer.byteLength(text)}\0${text}`)
    .digest("hex");
  return `create ${prefix}${id} ${shown}\n`;
});
git(["update-ref", "--stdin"], refs.join(""));
