import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { type LeftRefs, leftRefs } from "../../src/left-refs.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";

// Where a run found the refs, kept for the next one (CORE-1661), with no run and no git: the file itself, and what another
// process takes over. test/unit/refs.test.ts holds which refs count.

const reads = vi.hoisted(() => ({ before: (_path: string): void => {} }));
vi.mock("../../src/driver/run-store.js", async (original) => {
  const store = await original<typeof import("../../src/driver/run-store.js")>();
  return {
    ...store,
    readRegularFile: (path: string) => {
      reads.before(path);
      return store.readRegularFile(path);
    },
  };
});

const [ONE, TWO, THREE] = ["123", "124", "125"].map((ms) => `20261225T103500${ms}Z-a1b2c3`) as [string, string, string];
const MAIN = "refs/remotes/origin/main";
const [P, X, Y] = ["a", "b", "c"].map((char) => char.repeat(40)) as [string, string, string];
/** Where a run before found MAIN, as the next one hands it on. */
const FROM_P = { ref: MAIN, names: [MAIN, "remotes/origin/main", "origin/main"], was: P, led: P };
const atRest = (_: string, does: () => void): void => does();

let repo: FixtureRepo;
let dir: string;
let file: string;
let said: string;
let kept: LeftRefs;

const another = (): LeftRefs => leftRefs(dir);

beforeAll(() => {
  repo = createFixtureRepo({ "a.txt": "a\n" });
});
afterAll(() => repo.cleanup());
beforeEach(() => {
  dir = join(mkdtempSync(join(repo.stateHome, "refs-")), "seals");
  file = join(dir, `${ONE}.refs.json`);
  said = "";
  reads.before = () => {};
  kept = leftRefs(dir, (text) => {
    said += text;
  });
});

test("a run that goes on, or was killed, says where it found them and not where it left them", async () => {
  expect(kept.runs()).toEqual([]);
  await kept.open(ONE, { before: { [MAIN]: P }, earlier: [] });
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(another().found(ONE)).toEqual({ before: { [MAIN]: P }, earlier: [], after: null });
  expect(another().found(TWO)).toBeNull();
});

test("a run that ended says both, and stays when no ref moved: one can show later", async () => {
  await kept.open(ONE, { before: { [MAIN]: P }, earlier: [] });
  await kept.close(ONE, { [MAIN]: P });
  expect(another().found(ONE)).toEqual({ before: { [MAIN]: P }, earlier: [], after: { [MAIN]: P } });
  expect(said).toBe("");
});

test.each<[string, () => void]>([
  ["removed", () => rmSync(dirname(file), { recursive: true })],
  ["rewrote", () => appendFileSync(file, "x")],
  [
    "put a directory in the place of",
    () => {
      rmSync(file);
      mkdirSync(join(file, "x"), { recursive: true });
    },
  ],
])("what a turn %s is written again by the next step, and at the end", async (_, does) => {
  const found = { before: { [MAIN]: P }, earlier: [] };
  await kept.open(ONE, found);
  const text = readFileSync(file, "utf8");
  does();
  await kept.open(ONE, found);
  expect(readFileSync(file, "utf8")).toBe(text);
  does();
  await kept.close(ONE, null);
  expect(readFileSync(file, "utf8")).toBe(text);
});

test("an end that cannot be kept is said, and stops nothing", async () => {
  await kept.close(ONE, { [MAIN]: P });
  expect(said).toBe(
    "pharn-loop: cannot keep where the refs led when this run ended, for the next run: this run kept none\n",
  );
});

test("an end that cannot be kept says the system's reason on one line, its control characters and quotes as text", async () => {
  const file = join(dir, "..", 'a"\u001b[2J\nfile');
  const there = leftRefs(join(file, "seals"), (text) => {
    said += text;
  });
  await there.open(ONE, { before: { [MAIN]: P }, earlier: [] });
  rmSync(file, { recursive: true });
  writeFileSync(file, "");
  await there.close(ONE, { [MAIN]: P });
  expect(said).toMatch(/^pharn-loop: cannot keep where the refs led .+\/a"\\u001b\[2J\\u000afile\/seals.*\n$/);
});

test("another run takes over what moved, and removes the file only once it says so, and not that of a run that goes on", async () => {
  await kept.open(ONE, { before: { [MAIN]: P }, earlier: [] });
  await kept.close(ONE, { [MAIN]: X });
  await kept.open(TWO, { before: { [MAIN]: X }, earlier: [] });
  const { earlier, handedOn } = await another().takeOver(THREE, { [MAIN]: X }, (id, does) => {
    if (id !== TWO) does();
  });
  expect(earlier).toEqual([FROM_P]);
  expect(kept.runs()).toEqual([ONE, TWO]);
  await kept.open(THREE, { before: { [MAIN]: X }, earlier });
  handedOn();
  expect(kept.runs()).toEqual([TWO, THREE]);
  expect((await another().takeOver(ONE, { [MAIN]: X }, atRest)).earlier).toEqual(earlier);
});

test("does not hold a run against its own file, read beside another's", async () => {
  await kept.open(ONE, { before: { [MAIN]: P }, earlier: [] });
  await kept.open(TWO, { before: { [MAIN]: Y }, earlier: [] });
  const { earlier, handedOn } = await another().takeOver(ONE, { [MAIN]: Y }, atRest);
  expect(earlier).toEqual([]);
  handedOn();
  expect(kept.runs()).toEqual([ONE]);
});

test("a file written since it was read stays for the next run, which nobody else would tell", async () => {
  await kept.open(ONE, { before: { [MAIN]: P }, earlier: [] });
  const { handedOn } = await another().takeOver(TWO, { [MAIN]: P }, atRest);
  await kept.close(ONE, { [MAIN]: X });
  handedOn();
  expect(kept.runs()).toEqual([ONE]);
});

test("one that a third run took over just as this one reads it is found in that one's file", async () => {
  await kept.open(ONE, { before: { [MAIN]: P }, earlier: [] });
  let first = true;
  reads.before = (path) => {
    if (!first || path !== file) return;
    first = false;
    const other = JSON.parse(readFileSync(file, "utf8"));
    other.run = TWO;
    Object.assign(other, { before: { [MAIN]: X }, earlier: [FROM_P] });
    writeFileSync(join(dir, `${TWO}.refs.json`), JSON.stringify(other));
    rmSync(file);
  };
  expect((await another().takeOver(THREE, { [MAIN]: X }, atRest)).earlier).toEqual([FROM_P]);
  expect(first).toBe(false);
});

const good = { version: 1, run: ONE, before: { [MAIN]: P }, earlier: [], after: null };
test.each<[string, string]>([
  ["of another version", JSON.stringify({ ...good, version: 0 })],
  ["of another run", JSON.stringify({ ...good, run: TWO })],
  ["whose ref leads to no id", JSON.stringify({ ...good, before: { [MAIN]: "main" } })],
  ["with no word of the runs before it", JSON.stringify({ ...good, earlier: undefined })],
  ["with a name that git would take for two", JSON.stringify({ ...good, earlier: [{ ...FROM_P, names: ["a\nb"] }] })],
  ["with no word of how it ended", JSON.stringify({ ...good, after: undefined })],
  ["that is no JSON", "{"],
])("a file %s is taken for none that a run wrote, and hides nothing", async (_, text) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, text);
  expect(() => another().found(ONE)).toThrow(`${file} is not one this pharn-loop writes`);
  await expect(another().takeOver(TWO, {}, atRest)).rejects.toThrow("is not one this pharn-loop writes");
  another().write(ONE, { before: { [MAIN]: X }, earlier: [], after: null });
  expect(another().found(ONE)).toEqual({ before: { [MAIN]: X }, earlier: [], after: null });
});

test("what runs knew is what can be read of it, and nothing where the directory cannot be listed", async () => {
  expect(kept.known()).toEqual([]);
  await kept.open(ONE, { before: { [MAIN]: P }, earlier: [] });
  await kept.open(TWO, { before: { [MAIN]: X }, earlier: [FROM_P] });
  const two = { before: { [MAIN]: X }, earlier: [FROM_P], after: null };
  expect(another().known()).toEqual([{ before: { [MAIN]: P }, earlier: [], after: null }, two]);
  writeFileSync(file, "{");
  expect(another().known()).toEqual([two]);
  rmSync(dir, { recursive: true });
  writeFileSync(dir, "");
  expect(another().known()).toEqual([]);
  rmSync(dir);
  mkdirSync(dir, { mode: 0o311 });
  try {
    // Root lists it all the same, and finds nothing.
    expect(another().known()).toEqual([]);
  } finally {
    chmodSync(dir, 0o700);
  }
});

test("what a person took is written over a directory in its place too", () => {
  mkdirSync(join(file, "x"), { recursive: true });
  const taken = { before: { [MAIN]: X }, earlier: [], after: { [MAIN]: X } };
  another().write(ONE, taken);
  expect(another().found(ONE)).toEqual(taken);
});

test("a directory that nobody may list is not taken for an empty one, and a run's id alone names a file", async () => {
  await kept.open(ONE, { before: {}, earlier: [] });
  await expect(kept.open("../x", { before: {}, earlier: [] })).rejects.toThrow("not a run id");
  writeFileSync(join(dir, "x.refs.json"), "{}");
  expect(kept.runs()).toEqual([ONE]);
  chmodSync(dir, 0o311);
  try {
    // Root lists it all the same.
    if (process.getuid?.() === 0) expect(kept.runs()).toEqual([ONE]);
    else expect(() => kept.runs()).toThrow("EACCES");
  } finally {
    chmodSync(dir, 0o700);
  }
});
