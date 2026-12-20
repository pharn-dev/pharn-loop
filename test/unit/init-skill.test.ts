// The skill `pharn-loop init` installs for each agent (PL1.12, CORE-790): one body for every agent, within its byte
// budget, holding no process to follow, and a hash that tells a file init wrote from one a person changed.
import { describe, expect, test } from "vitest";
import { NAMED_ADAPTERS } from "../../src/agents/index.js";
import {
  AGENT_SKILLS,
  bodyWith,
  fileState,
  LAUNCHER,
  launcherFor,
  SKILL_BODY,
  SKILL_BUDGET_BYTES,
  SKILL_NAME,
  TASK_MARKER,
  writtenBy,
} from "../../src/init/skill.js";

/** A long version, so the budget holds for any release. */
const LONG_VERSION = "999.999.999-rc.999";
const AGENTS = Object.keys(AGENT_SKILLS);

/** The SKILL.md each agent gets with `launcher`. */
function skillOf(agent: string, launcher: string, version = LONG_VERSION): string {
  const skill = AGENT_SKILLS[agent];
  if (skill === undefined) throw new Error(`no skill for ${agent}`);
  const file = skill.files(launcher, version).find((each) => each.path === skill.skillPath);
  if (file === undefined) throw new Error(`no SKILL.md for ${agent}`);
  return file.text;
}

/** The frontmatter's lines and the body of a SKILL.md. */
function split(text: string): { frontmatter: string[]; body: string } {
  const match = /^---\n([\s\S]*?)\n---\n\n([\s\S]*)$/.exec(text);
  if (match === null) throw new Error("no frontmatter");
  return { frontmatter: (match[1] as string).split("\n"), body: match[2] as string };
}

function field(frontmatter: readonly string[], key: string): string | undefined {
  const line = frontmatter.find((each) => each.startsWith(`${key}: `));
  return line?.slice(key.length + 2);
}

/** The text outside fenced code blocks. */
function prose(body: string): string {
  return body.replaceAll(/```[\s\S]*?```/g, "");
}

test("every agent adapter has a skill, and no skill is for an agent without one", () => {
  expect(AGENTS.sort()).toEqual(Object.keys(NAMED_ADAPTERS).sort());
});

describe.each(AGENTS)("the skill of %s", (agent) => {
  test.each([true, false])(`fits in ${SKILL_BUDGET_BYTES} bytes, with a long version (Node project: %s)`, (node) => {
    const text = skillOf(agent, launcherFor(node, LONG_VERSION));
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(SKILL_BUDGET_BYTES);
  });

  test("holds no list, and no step or stage: it is no process to follow", () => {
    const { body } = split(skillOf(agent, launcherFor(false, LONG_VERSION)));
    for (const line of prose(body).split("\n")) expect(line).not.toMatch(/^\s*([-*+]|\d+[.)])\s/);
    expect(body).not.toMatch(/\bsteps?\b|\bstages?\b/i);
  });

  test("names itself as its directory does, as the Agent Skills specification asks", () => {
    const skill = AGENT_SKILLS[agent];
    const { frontmatter } = split(skillOf(agent, launcherFor(true, LONG_VERSION)));
    expect(field(frontmatter, "name")).toBe(SKILL_NAME);
    expect(skill?.skillPath).toMatch(new RegExp(`/${SKILL_NAME}/SKILL\\.md$`));
    expect(SKILL_NAME).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(SKILL_NAME.length).toBeLessThanOrEqual(64);
    const description = JSON.parse(field(frontmatter, "description") ?? '""') as string;
    expect(description.length).toBeGreaterThan(0);
    expect(description.length).toBeLessThanOrEqual(1024);
    expect(description).toContain(skill?.invoke);
  });

  test("starts run with the task as standard input in a quoted here-document, in the background", () => {
    const { body } = split(skillOf(agent, "npx --no pharn-loop"));
    const blocks = [...body.matchAll(/```sh\n([\s\S]*?)```/g)].map((match) => match[1] as string);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toContain(`nohup npx --no pharn-loop run - >"$log" 2>&1 <<'${TASK_MARKER}' &\n`);
    expect(body).toContain("npx --no pharn-loop status <id>");
    // A run started from a skill never runs commands on the host without a sandbox (PL2.5).
    expect(body).not.toContain("--accept-host-execution");
  });

  // The yes is the person's (CORE-1349): the skill asks before it names the command that records it. Its frontmatter
  // lets no command run without the agent's own permission prompt: a file of the repository would give that consent.
  test("has the agent ask the user before it accepts the host, and only then accept", () => {
    const { frontmatter, body } = split(skillOf(agent, "npx --no pharn-loop"));
    const asks = body.indexOf("If it says the run would execute on this host, ask the user");
    const yes = body.indexOf("Only after their yes, run `npx --no pharn-loop host accept` and start again.");
    expect(asks).toBeGreaterThan(-1);
    expect(yes).toBeGreaterThan(asks);
    expect(body.split("host accept")).toHaveLength(2);
    expect(body).toContain("may use their account: files, network and credentials");
    // The yes is for more than the task at hand.
    expect(body).toContain("this and every later run of this repository");
    expect(body).toContain("Never accept for them.");
    expect(frontmatter.join("\n")).not.toContain("allowed-tools");
  });

  test("is pristine as written, and changed once a byte of it is", () => {
    const text = skillOf(agent, launcherFor(true, "0.1.0"), "0.1.0");
    expect(fileState(text)).toBe("pristine");
    expect(fileState(text.replace("Tell the user", "Tell them"))).toBe("changed");
    expect(fileState(`${text}\n`)).toBe("changed");
  });

  test("is pristine with the CRLF line breaks a checkout gives it, and still changed once a byte of it is", () => {
    const crlf = skillOf(agent, launcherFor(true, "0.1.0"), "0.1.0").replaceAll("\n", "\r\n");
    expect(fileState(crlf)).toBe("pristine");
    expect(fileState(crlf.replace("Tell the user", "Tell them"))).toBe("changed");
  });

  test("names the version that wrote it", () => {
    const text = skillOf(agent, launcherFor(true, "0.3.0-rc.1"), "0.3.0-rc.1");
    expect(writtenBy(text)).toBe("0.3.0-rc.1");
    expect(writtenBy(text.replaceAll("\n", "\r\n"))).toBe("0.3.0-rc.1");
    expect(writtenBy("---\nname: pharn-loop\n---\n\nMine.\n")).toBeNull();
  });

  test("says what to do with a task that holds the marker line, which would end the here-document early", () => {
    const { body } = split(skillOf(agent, launcherFor(true, LONG_VERSION)));
    expect(body).toContain(
      "between the two marker lines; if a line of the task is the marker, change both to a word that no line of it is:\n\n```sh\n",
    );
    // The marker lines the sentence means are the two of the block that follows it.
    expect(body.split(TASK_MARKER)).toHaveLength(3);
  });
});

test("Claude Code's skill names the command file that is the same name, and Codex's names none", () => {
  expect(AGENT_SKILLS["claude-code"]?.shadows).toEqual([`.claude/commands/${SKILL_NAME}.md`]);
  expect(AGENT_SKILLS.codex?.shadows).toEqual([]);
});

describe("one body for every agent", () => {
  test.each([true, false])("the bodies are byte for byte the same (Node project: %s)", (node) => {
    const launcher = launcherFor(node, LONG_VERSION);
    const bodies = AGENTS.map((agent) => split(skillOf(agent, launcher)).body);
    for (const body of bodies) expect(body).toBe(bodyWith(launcher));
    expect(bodyWith(launcher)).toBe(SKILL_BODY.replaceAll(LAUNCHER, launcher));
    expect(bodyWith(launcher)).not.toContain(LAUNCHER);
  });

  test("the launcher is the pinned dev dependency in a Node project, and that exact version elsewhere", () => {
    expect(launcherFor(true, "0.1.0")).toBe("npx --no pharn-loop");
    expect(launcherFor(false, "0.1.0")).toBe("npx --yes pharn-loop@0.1.0");
  });
});

describe("Codex", () => {
  test("gets a policy file that keeps it from starting the skill on its own", () => {
    const files = AGENT_SKILLS.codex?.files("npx --no pharn-loop", "0.1.0") ?? [];
    const policy = files.find((file) => file.path.endsWith("/agents/openai.yaml"));
    expect(policy?.path).toBe(".agents/skills/pharn-loop/agents/openai.yaml");
    expect(policy?.text).toMatch(/\npolicy:\n {2}allow_implicit_invocation: false\n$/);
    expect(fileState(policy?.text ?? "")).toBe("pristine");
  });
});

describe("fileState", () => {
  test("a file with no hash line is a person's own: changed", () => {
    expect(fileState("---\nname: pharn-loop\n---\n\nMine.\n")).toBe("changed");
  });

  test("a hash line copied from another file is changed", () => {
    const one = skillOf("claude-code", "npx --no pharn-loop");
    const other = skillOf("codex", "npx --no pharn-loop");
    const hashLine = /^ {2}sha256: .*$/m.exec(one)?.[0] ?? "";
    expect(fileState(other.replace(/^ {2}sha256: .*$/m, hashLine))).toBe("changed");
  });

  test("two hash lines are changed", () => {
    const text = skillOf("claude-code", "npx --no pharn-loop");
    const hashLine = /^ {2}sha256: .*\n/m.exec(text)?.[0] ?? "";
    expect(fileState(text.replace(hashLine, hashLine + hashLine))).toBe("changed");
  });
});
