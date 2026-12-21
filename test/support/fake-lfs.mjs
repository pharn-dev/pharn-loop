#!/usr/bin/env node
// A Git LFS filter for tests, where git-lfs may not be installed: `filter.lfs.clean = node fake-lfs.mjs clean <store>`
// keeps the content in the directory <store>, under its SHA-256, and prints a pointer of the v1 spec; `filter.lfs.smudge
// = node fake-lfs.mjs smudge <store>` prints the content a pointer names. What is not a pointer is printed as it is, as
// git-lfs does. It reads standard input to its end, and ends on its own after TIMEOUT_MS, so it cannot leave git waiting.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const TIMEOUT_MS = 60_000;
setTimeout(() => process.exit(3), TIMEOUT_MS).unref();

const [mode, store] = process.argv.slice(2);
if ((mode !== "clean" && mode !== "smudge") || store === undefined) {
  throw new Error("usage: fake-lfs.mjs clean|smudge <store>");
}

const POINTER = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:([0-9a-f]{64})\nsize ([0-9]+)\n$/;

const parts = [];
for await (const chunk of process.stdin) parts.push(chunk);
const input = Buffer.concat(parts);
const pointer = input.length <= 1024 ? POINTER.exec(input.toString("latin1")) : null;
if (mode === "clean") {
  if (pointer !== null) {
    process.stdout.write(input);
  } else {
    const oid = createHash("sha256").update(input).digest("hex");
    mkdirSync(store, { recursive: true });
    writeFileSync(join(store, oid), input);
    process.stdout.write(`version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${input.length}\n`);
  }
} else {
  process.stdout.write(pointer === null ? input : readFileSync(join(store, pointer[1])));
}
