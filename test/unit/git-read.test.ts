import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { nulFields, readGit } from "../../src/gate/git-read.js";

const fields = (listing: string) => nulFields(Buffer.from(listing, "latin1")).map((field) => field.toString("latin1"));

test("splits a listing at each NUL, and keeps a field's bytes", () => {
  expect(fields("")).toEqual([]);
  expect(fields("a b\0c\n\xff\0")).toEqual(["a b", "c\n\xff"]);
});

test("keeps an empty field, so the fields after it stay in place", () => {
  expect(fields("a.js\0diff\0\0b.js\0diff\0unset\0")).toEqual(["a.js", "diff", "", "b.js", "diff", "unset"]);
});

test("keeps a last field that no NUL ends", () => {
  expect(fields("a\0b")).toEqual(["a", "b"]);
});

test("a read past its limit fails, also when git exits 0", () => {
  const bin = mkdtempSync(join(tmpdir(), "pharn-loop-fake-git-"));
  onTestFinished(() => rmSync(bin, { recursive: true, force: true }));
  // Node sends SIGTERM to a git that passes the limit. This one ignores it, so it always exits 0, as a real git does
  // when it has written everything before the signal.
  writeFileSync(join(bin, "git"), "#!/bin/sh\ntrap '' TERM\nprintf 'a.js\\0b.js\\0'\nexit 0\n", { mode: 0o755 });
  const read = (limit?: number) => readGit(bin, { PATH: `${bin}:/usr/bin:/bin` }, ["diff", "-z"], undefined, limit);
  expect(read().toString()).toBe("a.js\0b.js\0");
  expect(read(10).length).toBe(10);
  expect(() => read(9)).toThrow(/^git diff: .*ENOBUFS/);
});
