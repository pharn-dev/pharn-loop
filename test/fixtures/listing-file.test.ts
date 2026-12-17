// A listing's file loses its name before git writes to it. Where the file system keeps the name of an open file, as
// NFS does, removing it fails: the listing is read all the same, the file is closed, and its directory removed after.
import * as fs from "node:fs";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { createGit } from "../../src/git.js";
import { createFixtureRepo } from "../support/fixture-repo.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, mkdtempSync: vi.fn(actual.mkdtempSync), rmSync: vi.fn(actual.rmSync) };
});

describe("a listing whose file keeps its name while it is open", () => {
  test("is read, its file closed and its directory removed once git is done", () => {
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    fs.writeFileSync(`${repo.dir}/untracked.txt`, "u\n");
    const git = createGit(repo.env);
    vi.mocked(fs.rmSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
    });
    // /dev/fd lists the descriptors open in this process; where it is missing, the count is not checked.
    const fds = fs.existsSync("/dev/fd") ? () => fs.readdirSync("/dev/fd").length : undefined;
    const open = fds?.();

    expect(git.isClean(repo.dir)).toBe(false);

    const dir = vi.mocked(fs.mkdtempSync).mock.results.at(-1)?.value as string;
    expect(dir).toContain("pharn-loop-list-");
    expect(vi.mocked(fs.rmSync)).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(dir)).toBe(false);
    if (fds !== undefined) expect(fds()).toBe(open);
  });
});
