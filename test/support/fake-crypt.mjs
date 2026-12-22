#!/usr/bin/env node
// A stand-in for git-crypt, where it is not installed: `filter.git-crypt.clean = node fake-crypt.mjs clean` and
// `filter.git-crypt.smudge = node fake-crypt.mjs smudge`, each with `--key-name=<name>` for a named key. It does the four
// things of git-crypt a run depends on, read in git-crypt's source (commands.cpp): the key is the file
// `git-crypt/keys/<name, or default>` in the directory `git rev-parse --git-dir` names, which in a linked worktree is the
// worktree's own; clean encrypts whatever it reads, encrypted text too, the same way each time, with the key's last
// version; smudge decrypts with its first version what starts with the header, and prints anything else as it is; and
// both fail without a key. A key file holds one version per line. The cipher is no cipher. It ends on its own after
// TIMEOUT_MS, so it cannot leave git waiting.
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const TIMEOUT_MS = 60_000;
setTimeout(() => process.exit(3), TIMEOUT_MS).unref();

const HEADER = Buffer.from("\0GITCRYPT\0", "latin1");
const NONCE = 12;

const [mode, option] = process.argv.slice(2);
if ((mode !== "clean" && mode !== "smudge") || (option !== undefined && !option.startsWith("--key-name="))) {
  throw new Error("usage: fake-crypt.mjs clean|smudge [--key-name=<name>]");
}
const name = option === undefined ? "default" : option.slice("--key-name=".length);
const gitDir = execFileSync("git", ["rev-parse", "--git-dir"], { encoding: "utf8" }).trim();
const versions = readFileSync(join(gitDir, "git-crypt", "keys", name), "utf8")
  .split("\n")
  .filter(Boolean);

/** `bytes` under `key` and `nonce`: the same call undoes it. */
function applied(bytes, key, nonce) {
  const pad = createHmac("sha256", key).update(nonce).digest();
  return Buffer.from(bytes.map((byte, at) => byte ^ pad[at % pad.length]));
}

const parts = [];
for await (const chunk of process.stdin) parts.push(chunk);
const input = Buffer.concat(parts);
if (mode === "clean") {
  const key = versions.at(-1);
  const nonce = createHmac("sha1", key).update(input).digest().subarray(0, NONCE);
  process.stdout.write(Buffer.concat([HEADER, nonce, applied(input, key, nonce)]));
} else if (input.subarray(0, HEADER.length).equals(HEADER)) {
  const body = HEADER.length + NONCE;
  process.stdout.write(applied(input.subarray(body), versions[0], input.subarray(HEADER.length, body)));
} else {
  process.stdout.write(input);
}
