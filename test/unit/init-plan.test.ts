// What `pharn-loop init` decides from the files as they are (CORE-790), without a repository: the plan is pure.
import { describe, expect, test } from "vitest";
import { CONFIG_PATH, readConfig } from "../../src/config.js";
import { configText, FILL_IN, keysToFill, skeletonConfigText } from "../../src/init/config-file.js";
import { checkInit, installedPaths, planInit } from "../../src/init/index.js";
import { AGENT_SKILLS, launcherFor } from "../../src/init/skill.js";

const VERSION = "0.2.0";
const NODE_MANIFEST = `${JSON.stringify({ name: "app", scripts: { test: "vitest", lint: "biome check" } }, null, 2)}\n`;

/** `planInit` over `files`, which must succeed. */
function plan(files: Record<string, string>, agents = ["claude-code"], force = false) {
  const result = planInit({ agents, force, version: VERSION, ...over(files) });
  if ("error" in result) throw new Error(result.error);
  return result;
}

/** How a plan reads `files`, each a path relative to the repository root. */
function over(files: Record<string, string>) {
  return {
    read: (path: string) => files[path] ?? null,
    exists: (path: string) => Object.hasOwn(files, path),
  };
}

/** The skill file init of `version` writes for `agent`, in a project that is not a Node project. */
function skillOf(agent: string, version: string): { path: string; text: string } {
  const file = AGENT_SKILLS[agent]?.files(launcherFor(false, version), version)[0];
  if (file === undefined) throw new Error(`no skill for ${agent}`);
  return file;
}

describe("the configuration init writes", () => {
  test.each(["package.json", "fill-in"] as const)("is valid against the schema (gates: %s)", (gates) => {
    const read = readConfig(configText({ agent: "codex", gates }));
    expect(read).toEqual({
      values: expect.objectContaining({ agent: "codex", coverage: [expect.stringMatching(`^${FILL_IN}`)] }),
      fileOnly: {},
    });
  });

  test("names no gate in a Node project: a run takes the scripts from package.json at its base", () => {
    expect(JSON.parse(configText({ agent: "codex", gates: "package.json" }))).not.toHaveProperty("gate");
    expect(keysToFill(configText({ agent: "codex", gates: "package.json" }))).toEqual(["coverage"]);
    expect(keysToFill(configText({ agent: "codex", gates: "fill-in" }))).toEqual(["gate", "coverage"]);
  });

  test("keysToFill reads a file that starts with a byte order mark as readConfig does", () => {
    expect(keysToFill(`﻿${configText({ agent: "codex", gates: "fill-in" })}`)).toEqual(["gate", "coverage"]);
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
    expect(planInit({ agents: ["codex"], force: false, version: VERSION, ...over({ "package.json": "{" }) })).toEqual({
      error: "package.json is not JSON",
    });
  });

  test("an agent with no skill stops the plan", () => {
    expect(planInit({ agents: ["cursor"], force: false, version: VERSION, ...over({}) })).toEqual({
      error: 'no skill for the agent "cursor"',
    });
  });

  test("a package.json that starts with a byte-order mark gives its scripts, is pinned, and keeps the mark", () => {
    const result = plan({ "package.json": `\uFEFF${NODE_MANIFEST}` });
    const pinned = result.actions.find((action) => action.path === "package.json");
    expect(pinned).toMatchObject({ action: "pinned", text: expect.stringMatching(/^\uFEFF\{/) });
    expect(result.scripts).toEqual(["test", "lint"]);
  });

  test("a package.json that writes its test script twice gives no scripts, and the gate is left to fill in", () => {
    // npm and pnpm read the last of the two, `node --run` the first: which text a run would take cannot be told.
    const result = plan({ "package.json": NODE_MANIFEST.replace('"test":', '"test": "exit 0",\n    "test":') });
    expect(result.scripts).toEqual([]);
    expect(result.fillIn).toEqual(["gate", "coverage"]);
  });

  test("pharn-loop pinned to this version in dependencies is kept, and is no conflict", () => {
    const manifest = `${JSON.stringify({ name: "app", dependencies: { "pharn-loop": VERSION } })}\n`;
    const files = { "package.json": manifest };
    expect(plan(files).actions.find((action) => action.path === "package.json")).toEqual({
      path: "package.json",
      action: "kept",
      conflict: false,
      note: `pharn-loop ${VERSION} is pinned in dependencies`,
    });
    const check = checkInit({ agents: ["claude-code"], version: VERSION, ...over(files) });
    expect(check.filter((line) => line.includes("package.json"))).toEqual([]);
  });
});

describe("planInit for a new project", () => {
  const SKELETON = { vitest: "1.2.3", coverageV8: "1.2.4" };
  const planNew = (files: Record<string, string>, agents = ["claude-code"]) =>
    planInit({ agents, force: false, version: VERSION, skeleton: SKELETON, ...over(files) });

  test("writes the project, pinned, its configuration and the skill of a Node project, with nothing to fill in", () => {
    const result = planNew({});
    if ("error" in result) throw new Error(result.error);
    expect(result.actions.map(({ path, action }) => [path, action])).toEqual([
      ["package.json", "write"],
      [".gitignore", "write"],
      ["src/index.js", "write"],
      ["test/index.test.js", "write"],
      [CONFIG_PATH, "write"],
      [".claude/skills/pharn-loop/SKILL.md", "write"],
    ]);
    expect(result.scripts).toEqual(["test"]);
    expect(result.fillIn).toEqual([]);
    // What a second init finds: the files as this version writes them, and a configuration a run takes.
    const files: Record<string, string> = {};
    for (const action of result.actions) if ("text" in action) files[action.path] = action.text;
    expect(JSON.parse(files["package.json"] ?? "").devDependencies).toEqual({
      "@vitest/coverage-v8": "1.2.4",
      "pharn-loop": VERSION,
      vitest: "1.2.3",
    });
    expect(files[".claude/skills/pharn-loop/SKILL.md"]).toContain("npx --no pharn-loop");
    expect(checkInit({ agents: ["claude-code"], version: VERSION, ...over(files) })).toEqual([]);
  });

  test("its configuration is valid against the schema", () => {
    expect(readConfig(skeletonConfigText("codex"))).toEqual({
      values: { agent: "codex", setup: ["npm ci"], coverage: ["coverage/lcov.info"], junit: ["reports/junit.xml"] },
      fileOnly: {},
    });
  });

  test("replaces a configuration that is as init wrote it for any agent, nothing filled in", () => {
    const result = planNew({ [CONFIG_PATH]: configText({ agent: "codex", gates: "fill-in" }) });
    if ("error" in result) throw new Error(result.error);
    expect(result.actions).toContainEqual({
      path: CONFIG_PATH,
      action: "replace",
      text: skeletonConfigText("claude-code"),
    });
  });

  test("replaces it with the line breaks of a checkout that turns them into CRLF too: that is no change by hand", () => {
    const checkedOut = configText({ agent: "codex", gates: "fill-in" }).replaceAll("\n", "\r\n");
    const result = planNew({ [CONFIG_PATH]: checkedOut });
    if ("error" in result) throw new Error(result.error);
    expect(result.actions).toContainEqual(expect.objectContaining({ path: CONFIG_PATH, action: "replace" }));
  });

  test("stops at a configuration a person edited", () => {
    const mine = configText({ agent: "codex", gates: "fill-in" }).replace(FILL_IN, "");
    expect(planNew({ [CONFIG_PATH]: mine })).toEqual({
      error: `${CONFIG_PATH} is yours to edit and init never replaces it: move it away, or run init without --new`,
    });
  });

  test("leaves a .gitignore that has every line as it is, and adds to one that lacks some", () => {
    const actionOf = (text: string) => {
      const result = planNew({ ".gitignore": text });
      return "error" in result ? result.error : result.actions.find((action) => action.path === ".gitignore");
    };
    expect(actionOf("reports\nnode_modules\ncoverage\n")).toEqual({ path: ".gitignore", action: "unchanged" });
    expect(actionOf("dist\n")).toMatchObject({ action: "update", text: "dist\nnode_modules\ncoverage\nreports\n" });
  });

  test("an agent with no skill stops the plan", () => {
    expect(planNew({}, ["cursor"])).toEqual({ error: 'no skill for the agent "cursor"' });
  });
});

describe("a skill a newer version wrote", () => {
  const newer = skillOf("claude-code", "0.3.0");

  test("is kept, and named as a conflict: an older init does not move it back", () => {
    const result = plan({ [newer.path]: newer.text });
    expect(result.actions.at(-1)).toEqual({
      path: newer.path,
      action: "kept",
      conflict: true,
      note: `written by pharn-loop 0.3.0, newer than this ${VERSION}; init --force replaces it`,
    });
  });

  test("is replaced with force", () => {
    expect(plan({ [newer.path]: newer.text }, ["claude-code"], true).actions.at(-1)).toMatchObject({
      action: "update",
      text: skillOf("claude-code", VERSION).text,
    });
  });

  test("one an older version wrote is updated", () => {
    const older = skillOf("claude-code", "0.1.0");
    expect(plan({ [older.path]: older.text }).actions.at(-1)).toMatchObject({ action: "update" });
  });
});

describe("a skill whose line breaks a checkout turned into CRLF", () => {
  test("is unchanged, and is not written again", () => {
    const skill = skillOf("codex", VERSION);
    const result = plan({ [skill.path]: skill.text.replaceAll("\n", "\r\n") }, ["codex"]);
    expect(result.actions.find((action) => action.path === skill.path)).toEqual({
      path: skill.path,
      action: "unchanged",
    });
  });

  test("of an older version is updated, not kept as changed by hand", () => {
    const older = skillOf("codex", "0.1.0");
    const result = plan({ [older.path]: older.text.replaceAll("\n", "\r\n") }, ["codex"]);
    expect(result.actions.find((action) => action.path === older.path)).toMatchObject({ action: "update" });
  });
});

describe("a command file that is /pharn-loop already", () => {
  const COMMAND = ".claude/commands/pharn-loop.md";
  const SKILL = ".claude/skills/pharn-loop/SKILL.md";

  test("keeps init from installing the Claude Code skill over it", () => {
    expect(plan({ [COMMAND]: "another tool's command\n" }).actions.at(-1)).toEqual({
      path: SKILL,
      action: "kept",
      conflict: true,
      note: `${COMMAND} is /pharn-loop already, and the skill would be started in its place; init --force installs it`,
    });
  });

  test("the skill is installed with force", () => {
    const result = plan({ [COMMAND]: "another tool's command\n" }, ["claude-code"], true);
    expect(result.actions.at(-1)).toMatchObject({ path: SKILL, action: "write" });
  });

  test("a skill installed already is still updated", () => {
    const older = skillOf("claude-code", "0.1.0");
    const result = plan({ [COMMAND]: "another tool's command\n", [older.path]: older.text });
    expect(result.actions.at(-1)).toMatchObject({ path: SKILL, action: "update" });
  });

  test("does not concern Codex, whose prompts live outside the repository", () => {
    const result = plan({ [COMMAND]: "another tool's command\n" }, ["codex"]);
    expect(result.actions.map(({ action }) => action)).toEqual(["write", "write", "write"]);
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
    const lines = checkInit({ agents: ["claude-code"], version: VERSION, ...over({ [CONFIG_PATH]: "{}" }) });
    expect(lines).toContain("missing .claude/skills/pharn-loop/SKILL.md");
    expect(
      checkInit({ agents: ["claude-code"], version: VERSION, ...over({ [CONFIG_PATH]: '{"maxIter": 0}' }) }),
    ).toContain(`${CONFIG_PATH}: maxIter: takes 1 to 100, not 0`);
  });

  test("passes on the error of a plan that cannot be made", () => {
    expect(checkInit({ agents: ["codex"], version: VERSION, ...over({ "package.json": "[]" }) })).toEqual([
      "package.json is not a JSON object",
    ]);
  });
});
