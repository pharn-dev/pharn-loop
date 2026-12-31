// The parts of scripts/check-new-project.mjs that need no npm (CORE-1925): which commands it reads from the quick start, and
// what its registry answers. CI runs the script itself.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

const script = new URL("../../scripts/check-new-project.mjs", import.meta.url).href;
const { commandsFor, commandsOf, packument } = (await import(script)) as {
  commandsFor: (commands: string, agent: string) => string;
  commandsOf: (page: string) => string;
  packument: (manifest: object, tarball: Buffer, url: string) => object;
};

const page = (section: string) =>
  `# Quick start\n\n## Start a new project\n\n${section}\n## 1. Set it up\n\n\`\`\`bash\nno\n\`\`\`\n`;
const block = (text: string) => `\`\`\`bash\n${text}\n\`\`\`\n`;

describe("commandsOf", () => {
  test("reads the quick start's own commands, from the directory to the run", () => {
    const commands = commandsOf(readFileSync(new URL("../../docs/quick-start.md", import.meta.url), "utf8"));
    const lines = commands.trimEnd().split("\n");
    expect(lines[0]).toBe("mkdir my-project && cd my-project");
    expect(lines).toContain("npx pharn-loop init --new --agent claude-code");
    expect(lines.at(-1)).toMatch(/^npx pharn-loop run ".+"$/);
  });

  test("takes the section's block alone, and refuses a page with none, two or no section", () => {
    expect(commandsOf(page(block("a\nb")))).toBe("a\nb\n");
    expect(() => commandsOf(page("text\n"))).toThrow("has 0 shell blocks, not one");
    expect(() => commandsOf(page(block("a") + block("b")))).toThrow("has 2 shell blocks, not one");
    expect(() => commandsOf("# Quick start\n")).toThrow('has no section "## Start a new project"');
  });
});

test("commandsFor changes the agent's name and nothing else, and refuses commands that do not name it once", () => {
  expect(commandsFor("x --agent claude-code\ny\n", "codex")).toBe("x --agent codex\ny\n");
  expect(() => commandsFor("x\n", "codex")).toThrow("do not name --agent claude-code once");
});

test("packument names the one version as latest, with the tarball's own hash", () => {
  const tarball = Buffer.from("tarball");
  const integrity = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
  expect(packument({ name: "p", version: "1.2.3", bin: "b" }, tarball, "http://x/p.tgz")).toEqual({
    name: "p",
    "dist-tags": { latest: "1.2.3" },
    versions: { "1.2.3": { name: "p", version: "1.2.3", bin: "b", dist: { tarball: "http://x/p.tgz", integrity } } },
  });
});
