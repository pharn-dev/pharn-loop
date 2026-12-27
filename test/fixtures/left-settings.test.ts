import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { KEPT_VERSION, type LeftSettings, leftSettings } from "../../src/left-settings.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";

// What a run keeps of the repository's hooks and git settings for the next one (CORE-1608), with no run.

const ID = "20261225T103500123Z-a1b2c3";
const LATER = "20261225T103500124Z-a1b2c3";
const ALIAS = 'git setting "alias.x"';
const HOOK = 'git hook ".git/hooks/pre-commit"';

let repo: FixtureRepo;
let git: string;
let config: string;
let dir: string;
let file: string;
let said: string;
let kept: LeftSettings;

/** What another process, as the next `run`, finds. */
const another = (): LeftSettings => leftSettings(dir, git, repo.env);
const names = async (id = ID): Promise<string[]> => (await another().left(id)).changes.map(({ name }) => name);
const hook = (text: string): void => writeFileSync(join(git, "hooks/pre-commit"), text, { mode: 0o755 });

beforeAll(() => {
  repo = createFixtureRepo({ "a.txt": "a\n" });
  git = join(repo.dir, ".git");
  mkdirSync(join(git, "hooks"), { recursive: true });
  config = readFileSync(join(git, "config"), "utf8");
});
afterAll(() => repo.cleanup());

beforeEach(() => {
  dir = join(mkdtempSync(join(repo.stateHome, "kept-")), "seals");
  file = join(dir, `${ID}.git-settings.json`);
  said = "";
  kept = leftSettings(dir, git, repo.env, (text) => {
    said += text;
  });
});
afterEach(() => {
  writeFileSync(join(git, "config"), config);
  rmSync(join(git, "hooks/pre-commit"), { force: true });
});

describe("a run that compared at its end", () => {
  test("and changed nothing leaves no file", async () => {
    await kept.open(ID);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(kept.runs()).toEqual([ID]);
    await kept.close(ID, false);
    expect(existsSync(file)).toBe(false);
    expect(await another().left(ID)).toEqual({ ended: true, changes: [] });
  });

  test("and changed what is only in its own worktree leaves no file", async () => {
    await kept.open(ID);
    await kept.close(ID, true);
    expect(kept.runs()).toEqual([]);
  });

  test("leaves what it changed, and not what a person changes later", async () => {
    await kept.open(ID);
    repo.git("config", "alias.x", "status");
    await kept.close(ID, true);
    repo.git("config", "alias.mine", "log");
    expect(await another().left(ID)).toEqual({
      ended: true,
      changes: [{ name: ALIAS, says: `${ALIAS}: was not there; is "status" in ".git/config"` }],
    });
    repo.git("config", "--unset", "alias.x");
    expect(await names()).toEqual([]);
  });

  test("names a hook that changes itself afterwards, until it is gone", async () => {
    await kept.open(ID);
    hook("#!/bin/sh\necho '#' >> \"$0\"\n");
    await kept.close(ID, true);
    execFileSync(join(git, "hooks/pre-commit"));
    expect(await names()).toEqual([HOOK]);
    rmSync(join(git, "hooks/pre-commit"));
    expect(await names()).toEqual([]);
  });

  test("names a setting that it removed, until it is put back", async () => {
    repo.git("config", "alias.x", "status");
    await kept.open(ID);
    repo.git("config", "--unset", "alias.x");
    await kept.close(ID, true);
    expect(await names()).toEqual([ALIAS]);
    repo.git("config", "alias.x", "status");
    expect(await names()).toEqual([]);
  });

  test.each<[string, () => void]>([
    ["removes", () => rmSync(dirname(file), { recursive: true })],
    ["rewrites", () => appendFileSync(file, "x")],
  ])("names what a turn changed that %s the file", async (_, does) => {
    await kept.open(ID);
    repo.git("config", "alias.x", "status");
    does();
    await kept.close(ID, true);
    expect(await names()).toEqual([ALIAS]);
  });
});

describe("a run that could not compare at its end", () => {
  test("has every difference counted, a person's too", async () => {
    await kept.open(ID);
    repo.git("config", "alias.x", "status");
    expect(await another().left(ID)).toMatchObject({ ended: false, changes: [{ name: ALIAS }] });
    rmSync(file);
    await kept.close(ID, null);
    hook("#!/bin/sh\n");
    expect(await another().left(ID)).toMatchObject({ ended: false, changes: [{ name: HOOK }, { name: ALIAS }] });
  });

  test("says so when the reading itself fails", async () => {
    await kept.open(ID);
    writeFileSync(join(git, "config"), "[core\n");
    await kept.close(ID, true);
    expect(said).toMatch(/^pharn-loop: cannot say for the next run what this one changed of the git settings: .+\n$/s);
    writeFileSync(join(git, "config"), `${config}[alias]\n\tx = status\n`);
    expect(await another().left(ID)).toMatchObject({ ended: false, changes: [{ name: ALIAS }] });
  });

  test("and was not opened here leaves its file", async () => {
    await kept.open(ID);
    said = "";
    await leftSettings(dir, git, repo.env, (text) => {
      said += text;
    }).close(ID, true);
    expect(said).toContain("this run kept none");
    expect(kept.runs()).toEqual([ID]);
  });

  test("keeps what it found at first when it goes on", async () => {
    await kept.open(ID);
    repo.git("config", "alias.x", "status");
    const again = another();
    await again.open(ID);
    await again.close(ID, true);
    expect(await names()).toEqual([ALIAS]);
  });
});

describe("the directory", () => {
  test("lists the runs oldest first, and nothing else", async () => {
    expect(kept.runs()).toEqual([]);
    await kept.open(LATER);
    await kept.open(ID);
    for (const name of [`${ID}.json`, "x.git-settings.json"]) writeFileSync(join(dir, name), "{}");
    expect(kept.runs()).toEqual([ID, LATER]);
    kept.drop(ID);
    expect(kept.runs()).toEqual([LATER]);
    expect(leftSettings(join(dir, `${ID}.json`, "seals"), git, repo.env).runs()).toEqual([]);
  });

  test("that nobody may list is not taken for an empty one", async () => {
    await kept.open(ID);
    chmodSync(dir, 0o311);
    try {
      // Root lists it all the same.
      if (process.getuid?.() === 0) expect(kept.runs()).toEqual([ID]);
      else expect(() => kept.runs()).toThrow("EACCES");
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  test("takes a run's id alone", async () => {
    await expect(kept.open("../x")).rejects.toThrow("not a run id");
  });

  const other = { version: KEPT_VERSION, run: ID, changed: null, before: {} };
  test.each<[string, () => void, RegExp]>([
    ["of another version", () => writeFileSync(file, JSON.stringify({ ...other, version: 0 })), /not one this/],
    ["of another run", () => writeFileSync(file, JSON.stringify({ ...other, run: LATER })), /not one this/],
    ["with other names", () => writeFileSync(file, JSON.stringify({ ...other, changed: [1] })), /not one this/],
    ["with other settings", () => writeFileSync(file, JSON.stringify({ ...other, before: { x: {} } })), /not one this/],
    ["that is no JSON", () => writeFileSync(file, "{"), /not one this/],
    ["that is a link", () => symlinkSync("/dev/null", file), /is a symbolic link/],
    ["that is a pipe", () => execFileSync("mkfifo", [file]), /is not a regular file/],
  ])("refuses a file %s", async (_, puts, says) => {
    mkdirSync(dir, { recursive: true });
    puts();
    await expect(another().left(ID)).rejects.toThrow(says);
    await expect(another().open(ID)).rejects.toThrow(says);
  });
});
