// The line that says what to do next where a run has nothing to start from yet (CORE-1925).
import { describe, expect, test } from "vitest";
import { baseRedStep, projectStep } from "../../src/next-step.js";

const COMMIT = "commit your files: a run starts from the commit HEAD points to";
const LANGUAGE =
  "commit a test command that passes and writes an lcov or Cobertura report, and name both with gate and coverage in .pharn/loop.json";
const NEW = `for a new Node project, run pharn-loop init --new --agent <agent>, then npm install, and commit the files; for another language, ${LANGUAGE}`;
const FIX = "make the gate pass on the commit you start from, commit that, and start the run again";

describe("projectStep", () => {
  test.each([
    ["an empty repository", [".git"], NEW],
    ["one with a readme and a license", [".git", "README.md", "LICENSE"], NEW],
    ["one whose package.json is not committed", [".git", "package.json", "src"], COMMIT],
    ["one in another language", [".git", "go.mod", "main.go"], LANGUAGE],
  ])("%s", (_name, names, step) => {
    expect(projectStep(names)).toBe(step);
  });
});

describe("baseRedStep", () => {
  test.each([
    ["an empty base", [], [".git"], NEW],
    ["a base with a readme and an agent's skill", ["README.md", ".claude/skills/x/SKILL.md"], ["README.md"], NEW],
    ["an empty base, and a project made since", [], ["package.json"], COMMIT],
  ])("%s has no project to put right", (_name, base, names, step) => {
    expect(baseRedStep(base, names, true)).toBe(step);
  });

  test("a base with code: its gate has to pass there", () => {
    expect(baseRedStep(["src/a.js", "package.json"], ["src", "package.json"], true)).toBe(FIX);
  });

  test("with no setup command, the installed packages can be what is missing", () => {
    expect(baseRedStep(["package.json"], ["package.json"], false)).toBe(
      `${FIX}; a run's worktree has no installed packages: setup in .pharn/loop.json, such as "npm ci", installs them`,
    );
  });

  test("a base git does not list gets the line that suits any", () => {
    expect(baseRedStep(null, [".git"], true)).toBe(FIX);
  });
});
