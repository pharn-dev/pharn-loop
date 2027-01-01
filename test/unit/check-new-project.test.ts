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
const { checkRun, commandsFor, commandsOf, ownEnvironment, packed, packument, runCommands } = (await import(
  script
)) as {
  checkRun: (output: string, project: string, real: boolean, env: NodeJS.ProcessEnv) => void;
  commandsFor: (commands: string, agent: string) => string;
  commandsOf: (page: string) => string;
  ownEnvironment: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
  packed: (json: string) => { filename: string }[];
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

test("packed reads what npm pack --json prints as a list, and as an object with each package under its name", () => {
  const one = { filename: "p-1.2.3.tgz" };
  expect(packed(JSON.stringify([one]))).toEqual([one]);
  expect(packed(JSON.stringify({ p: one }))).toEqual([one]);
});

test("checkRun starts git with the environment it is given, not with the caller's configuration", () => {
  const dir = newDir();
  const project = join(dir, "project");
  mkdirSync(project);
  const env = isolatedGitEnv();
  const id = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  const git = (...args: string[]) => execFileSync("git", args, { cwd: project, env, encoding: "utf8" }).trim();
  git("init", "--quiet");
  git(...id, "commit", "--quiet", "--allow-empty", "--message", "base");
  const base = git("rev-parse", "HEAD");
  git("checkout", "--quiet", "-b", "run");
  mkdirSync(join(project, "src"));
  mkdirSync(join(project, "test"));
  writeFileSync(join(project, "src/slugify.js"), "");
  writeFileSync(join(project, "test/slugify.test.js"), "");
  git("add", "--all");
  git(...id, "commit", "--quiet", "--message", "run");
  const squash = git("rev-parse", "HEAD");
  git("checkout", "--quiet", "--detach", base);
  // The caller's own configuration names a command that git status starts.
  const ran = join(dir, "ran");
  writeFileSync(join(dir, "callers"), `[core]\n\tfsmonitor = "echo ran >> '${ran}'; false"\n`);
  const callers = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = join(dir, "callers");
  onTestFinished(() => {
    if (callers === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = callers;
  });
  const output = `stop: green (gate-passed): gate\nbranch: run\nsquash: ${squash}\ntestFirst: red\n`;

  checkRun(output, project, false, env);
  expect(existsSync(ran)).toBe(false);
  // git started with the caller's configuration does start it: the fixture holds.
  execFileSync("git", ["status"], { cwd: project, stdio: "ignore" });
  expect(existsSync(ran)).toBe(true);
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

  test("returns only once a command left in the background that passes over SIGTERM is gone", async () => {
    const dir = newDir();
    // It holds none of the shell's output, so the shell's end is all there is to see of it.
    const stubborn = `sh -c 'trap "" TERM; echo $$ > pid; while :; do sleep 1 || :; done' > /dev/null 2>&1 &`;
    const commands = `${stubborn}\nuntil [ -s pid ]; do sleep 0.05; done\necho started\nsleep 60`;
    const { output, ended } = await runCommands(commands, dir, process.env, 1_500, 500);
    expect({ output, ended }).toEqual({ output: "started\n", ended: "the limit of 1.5 s" });
    const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
    expect(() => process.kill(pid, 0)).toThrow("ESRCH");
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
