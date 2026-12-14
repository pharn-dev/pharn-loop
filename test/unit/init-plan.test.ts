// What `pharn-loop init` decides from the files as they are (PL1.12, CORE-790), without a repository: the plan is pure.
import { describe, expect, test } from "vitest";
import { CONFIG_PATH, readConfig } from "../../src/config.js";
import { configText, FILL_IN, keysToFill } from "../../src/init/config-file.js";
import { checkInit, installedPaths, planInit } from "../../src/init/index.js";

const VERSION = "0.2.0";
const NODE_MANIFEST = `${JSON.stringify({ name: "app", scripts: { test: "vitest", lint: "biome check" } }, null, 2)}\n`;

/** `planInit` over `files`, which must succeed. */
function plan(files: Record<string, string>, agents = ["claude-code"], force = false) {
  const result = planInit({ agents, force, version: VERSION, read: (path) => files[path] ?? null });
  if ("error" in result) throw new Error(result.error);
  return result;
}

describe("the configuration init writes", () => {
  test.each(["package.json", "fill-in"] as const)("is valid against the schema (gates: %s)", (gates) => {
    const read = readConfig(configText({ agent: "codex", gates }));
    expect(read).toEqual({
      values: expect.objectContaining({ agent: "codex", coverage: [expect.stringMatching(`^${FILL_IN}`)] }),
    });
  });

  test("names no gate in a Node project: a run takes the scripts from package.json at its base", () => {
    expect(JSON.parse(configText({ agent: "codex", gates: "package.json" }))).not.toHaveProperty("gate");
    expect(keysToFill(configText({ agent: "codex", gates: "package.json" }))).toEqual(["coverage"]);
    expect(keysToFill(configText({ agent: "codex", gates: "fill-in" }))).toEqual(["gate", "coverage"]);
  });

  test("keysToFill reads nothing from text that is not a JSON object", () => {
    expect(keysToFill("not json")).toEqual([]);
    expect(keysToFill("[]")).toEqual([]);
  });
});

describe("planInit", () => {
  test("in an empty repository writes the configuration with the gate to fill in, and the skill", () => {
    const result = plan({});
    expect(result.actions.map(({ path, action }) => [path, action])).toEqual([
      [CONFIG_PATH, "write"],
      [".claude/skills/pharn-loop/SKILL.md", "write"],
    ]);
    expect(result.fillIn).toEqual(["gate", "coverage"]);
    expect(result.scripts).toEqual([]);
  });

  test("in a Node project also pins the version, and names the scripts a run takes", () => {
    const result = plan({ "package.json": NODE_MANIFEST });
    expect(result.actions.map(({ path, action }) => [path, action])).toEqual([
      [CONFIG_PATH, "write"],
      ["package.json", "pinned"],
      [".claude/skills/pharn-loop/SKILL.md", "write"],
    ]);
    expect(result.scripts).toEqual(["test", "lint"]);
    expect(result.fillIn).toEqual(["coverage"]);
  });

  test("never replaces a configuration that differs, even with force, and reads what it still needs", () => {
    const mine = `${JSON.stringify({ agent: "codex", gate: ["make test"], coverage: `${FILL_IN}x` })}\n`;
    const result = plan({ [CONFIG_PATH]: mine }, ["claude-code"], true);
    expect(result.actions[0]).toEqual({
      path: CONFIG_PATH,
      action: "kept",
      conflict: false,
      note: "yours to edit: init never replaces it",
    });
    expect(result.fillIn).toEqual(["coverage"]);
    expect(result.scripts).toEqual([]);
  });

  test("a package.json that is not JSON stops the plan", () => {
    expect(
      planInit({
        agents: ["codex"],
        force: false,
        version: VERSION,
        read: (path) => (path === "package.json" ? "{" : null),
      }),
    ).toEqual({
      error: "package.json is not JSON",
    });
  });

  test("an agent with no skill stops the plan", () => {
    expect(planInit({ agents: ["cursor"], force: false, version: VERSION, read: () => null })).toEqual({
      error: 'no skill for the agent "cursor"',
    });
  });
});

describe("installedPaths", () => {
  test("lists the configuration, the manifest of a Node project, and each agent's files", () => {
    expect(installedPaths(["claude-code", "codex"], true)).toEqual([
      CONFIG_PATH,
      "package.json",
      ".claude/skills/pharn-loop/SKILL.md",
      ".agents/skills/pharn-loop/SKILL.md",
      ".agents/skills/pharn-loop/agents/openai.yaml",
    ]);
    expect(installedPaths(["codex"], false)).not.toContain("package.json");
  });
});

describe("checkInit", () => {
  test("names a configuration that is not valid", () => {
    const lines = checkInit({
      agents: ["claude-code"],
      version: VERSION,
      read: (path) => (path === CONFIG_PATH ? "{}" : null),
    });
    expect(lines).toContain("missing .claude/skills/pharn-loop/SKILL.md");
    expect(
      checkInit({
        agents: ["claude-code"],
        version: VERSION,
        read: (path) => (path === CONFIG_PATH ? '{"maxIter": 0}' : null),
      }),
    ).toContain(`${CONFIG_PATH}: maxIter: takes 1 to 100, not 0`);
  });

  test("passes on the error of a plan that cannot be made", () => {
    expect(
      checkInit({ agents: ["codex"], version: VERSION, read: (path) => (path === "package.json" ? "[]" : null) }),
    ).toEqual(["package.json is not a JSON object"]);
  });
});
