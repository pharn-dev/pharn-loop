import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { createFixtureRepo } from "../support/fixture-repo.js";

test("a fixture repository has one unsigned commit on main and a clean work tree", () => {
  const repo = createFixtureRepo({ "README.md": "# app\n", "src/index.js": "export {};\n" });
  onTestFinished(repo.cleanup);

  expect(repo.git("rev-list", "--count", "HEAD").trim()).toBe("1");
  expect(repo.git("branch", "--show-current").trim()).toBe("main");
  expect(repo.git("status", "--porcelain")).toBe("");
  expect(readFileSync(join(repo.dir, "src/index.js"), "utf8")).toBe("export {};\n");
  // The developer's global configuration is not read, so a global commit.gpgsign cannot sign or break the commit.
  expect(repo.git("log", "-1", "--format=%G?").trim()).toBe("N");
});

test("cleanup removes the repository and its state home", () => {
  const repo = createFixtureRepo();
  expect(existsSync(repo.stateHome)).toBe(true);
  expect(repo.env.XDG_STATE_HOME).toBe(repo.stateHome);
  repo.cleanup();
  expect(existsSync(repo.dir)).toBe(false);
  expect(existsSync(repo.stateHome)).toBe(false);
});

test("a path outside the repository is refused", () => {
  expect(() => createFixtureRepo({ "../escape.txt": "x" })).toThrow("fixture path outside the repo");
});

test("a name that starts with two dots stays inside the repository", () => {
  const repo = createFixtureRepo({ "..config": "x\n" });
  onTestFinished(repo.cleanup);
  expect(readFileSync(join(repo.dir, "..config"), "utf8")).toBe("x\n");
});

test.each([[".."], ["a/../../escape.txt"]])("%s is refused", (path) => {
  expect(() => createFixtureRepo({ [path]: "x" })).toThrow("fixture path outside the repo");
});

test("a fixture with no files still has its one commit", () => {
  const repo = createFixtureRepo({});
  onTestFinished(repo.cleanup);
  expect(repo.git("rev-list", "--count", "HEAD").trim()).toBe("1");
  expect(repo.git("ls-files")).toBe("");
});
