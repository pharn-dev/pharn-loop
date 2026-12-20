import { expect, test } from "vitest";
import { nulFields } from "../../src/gate/git-read.js";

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
