// The parts of scripts/check-new-project.mjs that need no npm (CORE-1925): which commands it reads from the quick start, how
// it runs and ends them, and what its registry answers. CI runs the script itself. And the step of new-project-run.yml that
// records a run, which no pull request runs.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, onTestFinished, test } from "vitest";
import { isolatedGitEnv } from "../support/fixture-repo.js";

const script = new URL("../../scripts/check-new-project.mjs", import.meta.url).href;
const { commandsFor, commandsOf, ownEnvironment, packument, runCommands } = (await import(script)) as {
  commandsFor: (commands: string, agent: string) => string;
  commandsOf: (page: string) => string;
  ownEnvironment: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
  packument: (manifest: object, tarball: Buffer, url: string) => object;
  runCommands: (
    commands: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    limitMs: number,
    graceMs?: number,
  ) => Promise<{ code: number | null; output: string; ended: string | null }>;
};

/** A new directory, removed when the test ends. */
function newDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-check-new-project-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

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

test("ownEnvironment drops npm's settings and the repository a git hook names, and keeps the rest", () => {
  // git gives a hook GIT_DIR: with it, the page's `git add` and `git commit` would act on the caller's repository.
  const env = { GIT_DIR: "/r/.git", GIT_INDEX_FILE: "i", npm_config_registry: "x", NPM_CONFIG_USERCONFIG: "y" };
  expect(ownEnvironment({ ...env, HOME: "/h", CODEX_HOME: "/c" })).toEqual({ HOME: "/h", CODEX_HOME: "/c" });
});

describe("runCommands", () => {
  test("gives the exit code and standard output alone, where the run's summary is", async () => {
    const commands = "printf 'no line end' >&2; echo 'stop: green'; exit 3";
    expect(await runCommands(commands, newDir(), process.env, 30_000)).toEqual({
      code: 3,
      output: "stop: green\n",
      ended: null,
    });
  });

  test("at the limit asks the commands to end, so that a driver ends its agent, and says so", async () => {
    const dir = newDir();
    // As the driver does: what it started is in a group of its own, and it ends that when it is asked to end itself.
    writeFileSync(
      join(dir, "driver.mjs"),
      `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const agent = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
process.once("SIGTERM", () => {
  agent.once("exit", () => {
    writeFileSync("ended", "");
    process.exit(1);
  });
  agent.kill("SIGKILL");
});
console.log("started");
`,
    );
    const { code, output, ended } = await runCommands(`'${process.execPath}' driver.mjs`, dir, process.env, 3_000);
    expect(code).not.toBe(0);
    expect(output).toBe("started\n");
    expect(ended).toBe("the limit of 3 s");
    expect(existsSync(join(dir, "ended"))).toBe(true);
  });

  test("kills commands that do not end when they are asked to", async () => {
    const commands = "trap '' TERM; echo started; while :; do sleep 1 || :; done";
    const { code, ended } = await runCommands(commands, newDir(), process.env, 500, 500);
    expect({ code, ended }).toEqual({ code: null, ended: "the limit of 0.5 s" });
  });

  test("passes a signal that would end the script on to the commands, which a terminal's does not reach", async () => {
    const before = process.listenerCount("SIGHUP");
    const running = runCommands("sleep 60", newDir(), process.env, 30_000);
    process.emit("SIGHUP", "SIGHUP");
    expect(await running).toEqual({ code: null, output: "", ended: "SIGHUP" });
    expect(process.listenerCount("SIGHUP")).toBe(before);
  });
});

test("the record step of new-project-run.yml fails when the recorder fails, and so uploads no artifact without a record", () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const workflow = readFileSync(join(root, ".github/workflows/new-project-run.yml"), "utf8");
  const block = /- name: Record the run\n[\s\S]*?\n {8}run: \|\n((?: {10}.*\n|\n)+)/.exec(workflow)?.[1] ?? "";
  expect(block).toContain("real-run.mjs collect");
  const temp = newDir();
  const project = join(temp, "new-project", "my-project");
  mkdirSync(project, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: project, env: isolatedGitEnv() });
  git("init", "--quiet");
  // A state the recorder cannot read.
  mkdirSync(join(project, ".git/pharn-loop/runs/r"), { recursive: true });
  writeFileSync(join(project, ".git/pharn-loop/runs/r/state.json"), '{ "task": "t" }');
  const env = { ...isolatedGitEnv(), RUNNER_TEMP: temp, GITHUB_STEP_SUMMARY: join(temp, "summary.md") };
  // `bash -e`, as GitHub runs a step that names no shell: a pipe's exit code is its last command's.
  const step = spawnSync("bash", ["-e", "-c", block.replace(/^ {10}/gm, "")], { cwd: root, env, encoding: "utf8" });
  expect(step.stderr).toContain("real-run");
  expect(step.status).not.toBe(0);
});
