// The files of a new project (`init --new`, CORE-1925), and what counts as a repository with no code.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { discoverGates } from "../../src/gate/discover.js";
import { simpleWords } from "../../src/gate/shell.js";
import { codeIn, SKELETON_PATHS, skeletonOf, withIgnored } from "../../src/init/skeleton.js";
import { readDevVersion, testToolVersions } from "../../src/version.js";

const SCRIPT =
  "vitest run --coverage.enabled --coverage.provider=v8 --coverage.reporter=lcov '--coverage.include=src/**' " +
  "--reporter=default --reporter=junit --outputFile.junit=reports/junit.xml";

describe("the new project", () => {
  const skeleton = skeletonOf({ vitest: "1.2.3", coverageV8: "1.2.4" });

  test("is the same text each time, with the versions it is given", () => {
    expect(skeleton.manifest).toBe(`{
  "name": "my-project",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "${SCRIPT}"
  },
  "devDependencies": {
    "@vitest/coverage-v8": "1.2.4",
    "vitest": "1.2.3"
  }
}
`);
    expect(skeleton.files).toEqual({
      "src/index.js":
        "/** The project's name. A first file with a test that passes: replace both with your own. */\n" +
        'export const projectName = () => "my-project";\n',
      "test/index.test.js":
        'import { expect, test } from "vitest";\nimport { projectName } from "../src/index.js";\n\n' +
        'test("the project has a name", () => {\n  expect(projectName()).toBe("my-project");\n});\n',
    });
    expect([".gitignore", ...Object.keys(skeleton.files)]).toEqual(SKELETON_PATHS);
  });

  test("has one gate, a command the swap check can add test files to: sh would not expand its glob", () => {
    expect(discoverGates(skeleton.manifest)).toEqual({ gates: [{ script: "test", command: SCRIPT }] });
    expect(simpleWords(SCRIPT)).toContain("--coverage.include=src/**");
  });

  test("gets the versions this repository's own tests run with", () => {
    const { devDependencies } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    expect(testToolVersions()).toEqual({
      vitest: devDependencies.vitest,
      coverageV8: devDependencies["@vitest/coverage-v8"],
    });
  });

  test.each([[null], [{}], [{ devDependencies: {} }], [{ devDependencies: { vitest: 1 } }]])(
    "a package.json without the version, %j, is an error and not a project with none",
    (manifest) => {
      expect(() => readDevVersion(manifest, "vitest")).toThrow("package.json has no dev dependency vitest");
    },
  );
});

describe("the .gitignore of a new project", () => {
  test.each([
    ["none", null, "node_modules\ncoverage\nreports\n"],
    ["an empty one", "", "node_modules\ncoverage\nreports\n"],
    ["one with other lines", "dist\n*.log\n", "dist\n*.log\nnode_modules\ncoverage\nreports\n"],
    ["one whose last line has no end", "dist", "dist\nnode_modules\ncoverage\nreports\n"],
    ["one with some of the lines", "coverage\ndist\n", "coverage\ndist\nnode_modules\nreports\n"],
    // A pattern with a slash does not match a link of that name (CORE-1599).
    ["one with a slash at the end", "node_modules/\n", "node_modules/\nnode_modules\ncoverage\nreports\n"],
    ["one with CRLF line ends", "dist\r\nreports\r\n", "dist\r\nreports\r\nnode_modules\r\ncoverage\r\n"],
    [
      "one that takes a line back later",
      "coverage\nreports\nnode_modules\n!coverage\n",
      "coverage\nreports\nnode_modules\n!coverage\ncoverage\n",
    ],
    [
      "one that takes all back with a pattern",
      "node_modules\ncoverage\nreports\n!/*/\n",
      "node_modules\ncoverage\nreports\n!/*/\nnode_modules\ncoverage\nreports\n",
    ],
    [
      "one that takes a line back with two stars twice",
      "node_modules\ncoverage\nreports\n!**/**/coverage\n",
      "node_modules\ncoverage\nreports\n!**/**/coverage\nnode_modules\ncoverage\nreports\n",
    ],
    [
      "one that takes a line back with an escape",
      "node_modules\ncoverage\nreports\n!coverag\\e\n",
      "node_modules\ncoverage\nreports\n!coverag\\e\nnode_modules\ncoverage\nreports\n",
    ],
    [
      "one that takes a line back with a set",
      "node_modules\ncoverage\nreports\n!report[a-z]\n",
      "node_modules\ncoverage\nreports\n!report[a-z]\nnode_modules\ncoverage\nreports\n",
    ],
    [
      "one that takes others back",
      "coverage\nreports\nnode_modules\n!.env.example\n!src/coverage\n",
      "coverage\nreports\nnode_modules\n!.env.example\n!src/coverage\n",
    ],
    [
      "one that has a line again after it",
      "!reports\nnode_modules\ncoverage\nreports\n",
      "!reports\nnode_modules\ncoverage\nreports\n",
    ],
    ["one with all of them", "reports\nnode_modules\ncoverage", "reports\nnode_modules\ncoverage"],
  ])("from %s", (_name, existing, expected) => {
    expect(withIgnored(existing)).toBe(expected);
  });
});

describe("codeIn", () => {
  test("a repository a host or an agent has just made holds no code", () => {
    const names = [
      ".git",
      ".gitignore",
      ".gitattributes",
      ".DS_Store",
      "README.md",
      "readme",
      "LICENSE",
      "LICENCE.txt",
    ];
    const agents = ["LICENSE-MIT", "CLAUDE.md", "AGENTS.md", ".claude", ".agents", ".codex", ".pharn"];
    expect(codeIn([...names, ...agents])).toEqual([]);
    expect(codeIn([])).toEqual([]);
  });

  test("a readme in any language and a license by its name are no code; a program named like one is", () => {
    const texts = [
      "README.pl.md",
      "README_zh-CN.md",
      "Readme.rst",
      "LICENSE.md",
      "LICENSE-APACHE",
      "LICENSE-APACHE-2.0",
    ];
    expect(codeIn([...texts, "LICENSE-MIT.txt", "LICENSE-BSD-3-Clause"])).toEqual([]);
    const code = ["license-checker", "license-server", "license.go", "readme.js", "readme.py"];
    expect(codeIn(code)).toEqual(code);
  });

  test("any other name is code, sorted", () => {
    const names = ["src", ".git", "go.mod", "package.json", ".github", "readme-generator", "README.md", "licenses"];
    expect(codeIn(names)).toEqual([".github", "go.mod", "licenses", "package.json", "readme-generator", "src"]);
  });
});
