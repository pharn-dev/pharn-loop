// Where a run's worktree lives: under the user's state home, never in the checkout or the git directory.
import { describe, expect, test } from "vitest";
import { stateHome, worktreePath, worktreesDir } from "../../src/worktree-path.js";

const ID = "20261211T103500123Z-a1b2c3";

describe("stateHome", () => {
  test("is XDG_STATE_HOME when it is an absolute path", () => {
    expect(stateHome({ XDG_STATE_HOME: "/state", HOME: "/home/me" })).toBe("/state");
  });

  test("is ~/.local/state without XDG_STATE_HOME, or with a relative one, which the specification says to ignore", () => {
    expect(stateHome({ HOME: "/home/me" })).toBe("/home/me/.local/state");
    expect(stateHome({ XDG_STATE_HOME: "state", HOME: "/home/me" })).toBe("/home/me/.local/state");
  });

  test.each([[{}], [{ HOME: "home" }], [{ XDG_STATE_HOME: "", HOME: "" }]])("refuses %j", (env) => {
    expect(() => stateHome(env)).toThrow("no place for the run's worktree");
  });
});

describe("worktreesDir", () => {
  const env = { XDG_STATE_HOME: "/state" };

  test("is named by the repository and a key of its git common directory", () => {
    expect(worktreesDir(env, "/nowhere/projects/shop/.git")).toMatch(
      /^\/state\/pharn-loop\/worktrees\/shop-[0-9a-f]{8}$/,
    );
  });

  test("takes a bare repository's own name", () => {
    expect(worktreesDir(env, "/nowhere/shop.git")).toMatch(/\/shop\.git-[0-9a-f]{8}$/);
  });

  test("two repositories with the same name get two directories", () => {
    expect(worktreesDir(env, "/nowhere/a/shop/.git")).not.toBe(worktreesDir(env, "/nowhere/b/shop/.git"));
  });

  test.each([
    ["/nowhere/my shop$(x)/.git", /\/my-shop--x--[0-9a-f]{8}$/],
    ["/nowhere/../.git", /\/repo-[0-9a-f]{8}$/],
    ["/nowhere/日本/.git", /\/---[0-9a-f]{8}$/],
    [`/nowhere/${"n".repeat(60)}/.git`, new RegExp(`/${"n".repeat(40)}-[0-9a-f]{8}$`)],
  ])("makes %j a safe name", (commonDir, expected) => {
    expect(worktreesDir(env, commonDir)).toMatch(expected);
  });
});

describe("worktreePath", () => {
  test("is the run id under the repository's directory", () => {
    const env = { XDG_STATE_HOME: "/state" };
    expect(worktreePath(env, "/nowhere/shop/.git", ID)).toBe(`${worktreesDir(env, "/nowhere/shop/.git")}/${ID}`);
  });

  test("refuses an id that is not a run id", () => {
    expect(() => worktreePath({ XDG_STATE_HOME: "/state" }, "/r/.git", "../x")).toThrow("not a run id");
  });
});
