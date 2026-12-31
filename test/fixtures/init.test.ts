// `pharn-loop init` in a real git repository (CORE-790): what it writes, that a second init changes nothing,
// that a file changed by hand is kept, and that it writes nothing outside the repository.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { EXIT_OK, EXIT_STOPPED, EXIT_USAGE } from "../../src/cli.js";
import { CONFIG_PATH, readConfig } from "../../src/config.js";
import { FILL_IN } from "../../src/init/config-file.js";
import { version } from "../../src/version.js";
import { runCli } from "../support/driver-harness.js";
import { createFixtureRepo, type FixtureRepo, isolatedGitEnv } from "../support/fixture-repo.js";

/** The directory stat() answers for as on another file system, which a test cannot mount on every platform without root. */
const mounted = vi.hoisted(() => ({ at: null as string | null }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const statSync = ((path, options) => {
    const stat = fs.statSync(path, options);
    const other = stat !== undefined && mounted.at !== null && String(path).startsWith(mounted.at);
    return other ? Object.assign(stat, { dev: Number(stat.dev) + 1 }) : stat;
  }) as typeof fs.statSync;
  return { ...fs, statSync };
});

const CLAUDE_SKILL = ".claude/skills/pharn-loop/SKILL.md";
const CODEX_SKILL = ".agents/skills/pharn-loop/SKILL.md";
const CODEX_POLICY = ".agents/skills/pharn-loop/agents/openai.yaml";
const NODE_MANIFEST = `${JSON.stringify(
  { name: "app", private: true, scripts: { "test:coverage": "vitest --coverage", lint: "biome check" } },
  null,
  2,
)}\n`;

function repoWith(files: Record<string, string> = { "README.md": "# app\n" }): FixtureRepo {
  const repo = createFixtureRepo(files);
  onTestFinished(repo.cleanup);
  return repo;
}

function read(repo: FixtureRepo, path: string): string {
  return readFileSync(join(repo.dir, path), "utf8");
}

function write(repo: FixtureRepo, path: string, text: string): void {
  mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
  writeFileSync(join(repo.dir, path), text);
}

/** Each file's bytes and modification time, to tell that a second init touched none of them. */
function snapshot(repo: FixtureRepo, paths: readonly string[]): Record<string, { text: string; mtimeMs: number }> {
  return Object.fromEntries(
    paths.map((path) => [path, { text: read(repo, path), mtimeMs: statSync(join(repo.dir, path)).mtimeMs }]),
  );
}

describe("init in a Node project", () => {
  test("writes the configuration, pins this version and installs the skill", async () => {
    const repo = repoWith({ "package.json": NODE_MANIFEST });
    const result = await runCli(["init", "--agent", "claude-code"], repo);
    expect(result).toEqual({
      code: EXIT_OK,
      stdout: [
        `wrote ${CONFIG_PATH}`,
        `pinned pharn-loop ${version} in package.json: run your package manager's install`,
        `wrote ${CLAUDE_SKILL}`,
        "gate: the scripts test:coverage, lint of package.json, at the commit a run starts from",
        `fill in: coverage in ${CONFIG_PATH}`,
        `commit these files: a run reads ${CONFIG_PATH} from the commit it starts from`,
        "claude-code: type /pharn-loop <task>",
        "",
      ].join("\n"),
      stderr: "",
    });
    const config = JSON.parse(read(repo, CONFIG_PATH));
    expect(config).toMatchObject({ agent: "claude-code", coverage: expect.stringMatching(`^${FILL_IN}`) });
    expect(config).not.toHaveProperty("gate");
    expect(JSON.parse(read(repo, "package.json")).devDependencies).toEqual({ "pharn-loop": version });
    expect(read(repo, CLAUDE_SKILL)).toContain('nohup npx --no pharn-loop run - >"$log"');
  });
});

describe("init in a project that is not a Node project", () => {
  test("marks the gate to fill in, pins nothing, and the skill runs this exact version", async () => {
    const repo = repoWith();
    const result = await runCli(["init", "--agent", "codex"], repo);
    expect(result.code).toBe(EXIT_OK);
    expect(result.stdout).toContain(`fill in: gate and coverage in ${CONFIG_PATH}\n`);
    expect(result.stdout).toContain(`wrote ${CODEX_SKILL}\nwrote ${CODEX_POLICY}\n`);
    expect(result.stdout).toContain("codex: type $pharn-loop <task>\n");
    expect(result.stdout).not.toContain("package.json");
    expect(JSON.parse(read(repo, CONFIG_PATH)).gate).toEqual([expect.stringMatching(`^${FILL_IN}`)]);
    expect(read(repo, CODEX_SKILL)).toContain(`nohup npx --yes pharn-loop@${version} run - >"$log"`);
    expect(repo.git("status", "--porcelain", "--untracked-files=all").split("\n").sort().filter(Boolean)).toEqual(
      [CODEX_POLICY, CODEX_SKILL, CONFIG_PATH].map((path) => `?? ${path}`).sort(),
    );
  });

  test("runs from a directory below the root, and writes at the root", async () => {
    const repo = repoWith({ "src/a.txt": "a\n" });
    const result = await runCli(["init", "--agent", "codex"], join(repo.dir, "src"), repo.env);
    expect(result.code).toBe(EXIT_OK);
    expect(read(repo, CONFIG_PATH)).toContain('"agent": "codex"');
  });
});

describe("init a second time", () => {
  test("changes nothing: every file is unchanged, its bytes and its modification time", async () => {
    const repo = repoWith({ "package.json": NODE_MANIFEST });
    expect((await runCli(["init", "--agent", "claude-code", "--agent", "codex"], repo)).code).toBe(EXIT_OK);
    const paths = [CONFIG_PATH, "package.json", CLAUDE_SKILL, CODEX_SKILL, CODEX_POLICY];
    const before = snapshot(repo, paths);
    const status = repo.git("status", "--porcelain", "--untracked-files=all");
    const again = await runCli(["init", "--agent", "claude-code", "--agent", "codex"], repo);
    expect(again.code).toBe(EXIT_OK);
    expect(again.stdout).toBe(
      [
        ...paths.map((path) => `unchanged ${path}`),
        `fill in: coverage in ${CONFIG_PATH}`,
        "claude-code: type /pharn-loop <task>",
        "codex: type $pharn-loop <task>",
        "",
      ].join("\n"),
    );
    expect(snapshot(repo, paths)).toEqual(before);
    expect(repo.git("status", "--porcelain", "--untracked-files=all")).toBe(status);
  });

  test("without --agent updates the agents installed already", async () => {
    const repo = repoWith();
    await runCli(["init", "--agent", "codex"], repo);
    const again = await runCli(["init"], repo);
    expect(again.code).toBe(EXIT_OK);
    expect(again.stdout).toContain(`unchanged ${CODEX_SKILL}\n`);
    expect(again.stdout).not.toContain(CLAUDE_SKILL);
  });

  test("updates a skill an older version wrote, as it is untouched", async () => {
    const repo = repoWith();
    await runCli(["init", "--agent", "claude-code"], repo);
    // What an older version would have written: a pristine file of other text.
    const { AGENT_SKILLS, launcherFor } = await import("../../src/init/skill.js");
    const older = AGENT_SKILLS["claude-code"]?.files(launcherFor(false, "0.0.0-old"), "0.0.0-old")[0]?.text ?? "";
    write(repo, CLAUDE_SKILL, older);
    const again = await runCli(["init", "--agent", "claude-code"], repo);
    expect(again.code).toBe(EXIT_OK);
    expect(again.stdout).toContain(`updated ${CLAUDE_SKILL}\n`);
    expect(read(repo, CLAUDE_SKILL)).toContain(`pharn-loop@${version}`);
  });

  test("keeps a skill a newer version wrote, and exits 1: it does not move the project back; --force does", async () => {
    const repo = repoWith();
    await runCli(["init", "--agent", "claude-code"], repo);
    const { AGENT_SKILLS, launcherFor } = await import("../../src/init/skill.js");
    const newer = AGENT_SKILLS["claude-code"]?.files(launcherFor(false, "999.0.0"), "999.0.0")[0]?.text ?? "";
    write(repo, CLAUDE_SKILL, newer);
    const kept = await runCli(["init", "--agent", "claude-code"], repo);
    expect(kept.code).toBe(EXIT_STOPPED);
    expect(kept.stdout).toContain(
      `kept ${CLAUDE_SKILL}: written by pharn-loop 999.0.0, newer than this ${version}; init --force replaces it\n`,
    );
    expect(read(repo, CLAUDE_SKILL)).toBe(newer);
    const forced = await runCli(["init", "--agent", "claude-code", "--force"], repo);
    expect(forced.code).toBe(EXIT_OK);
    expect(read(repo, CLAUDE_SKILL)).toContain(`pharn-loop@${version}`);
  });

  test("changes no skill whose line breaks a checkout turned into CRLF", async () => {
    const repo = repoWith();
    await runCli(["init", "--agent", "codex"], repo);
    const crlf = Object.fromEntries(
      [CODEX_SKILL, CODEX_POLICY].map((path) => [path, read(repo, path).replaceAll("\n", "\r\n")]),
    );
    for (const [path, text] of Object.entries(crlf)) write(repo, path, text);
    const again = await runCli(["init"], repo);
    expect(again.code).toBe(EXIT_OK);
    expect(again.stdout).toContain(`unchanged ${CODEX_SKILL}\nunchanged ${CODEX_POLICY}\n`);
    for (const [path, text] of Object.entries(crlf)) expect(read(repo, path)).toBe(text);
  });
});

describe("init --new", () => {
  const SKELETON = ["package.json", ".gitignore", "src/index.js", "test/index.test.js"];
  const listed = (repo: FixtureRepo) => repo.git("status", "--porcelain", "--untracked-files=all");
  const OFFER = "no code here yet: pharn-loop init --new --agent codex writes a Node project";

  test("in a repository with no commit writes a project and names each file, and init --check then finds nothing", async () => {
    const repo = repoWith({});
    repo.git("update-ref", "-d", "HEAD");
    const result = await runCli(["init", "--new", "--agent", "claude-code"], repo);
    expect(result).toMatchObject({ code: EXIT_OK, stderr: "" });
    for (const path of [...SKELETON, CONFIG_PATH, CLAUDE_SKILL]) {
      expect(result.stdout).toContain(`wrote ${path}\n`);
      expect(existsSync(join(repo.dir, path)), path).toBe(true);
    }
    expect(result.stdout).toContain("\nnext: run npm install, commit the files with package-lock.json, then npx");
    expect(result.stdout).not.toContain("fill in:");
    expect(result.stdout).not.toContain(OFFER);
    expect(JSON.parse(read(repo, "package.json")).devDependencies["pharn-loop"]).toBe(version);
    expect((await runCli(["init", "--check"], repo)).code).toBe(EXIT_OK);
  });

  test("keeps a readme, a license and the lines of a .gitignore", async () => {
    const files = { "README.md": "# app\n", LICENSE: "MIT\n", ".gitignore": "dist\n" };
    const repo = repoWith(files);
    const result = await runCli(["init", "--new", "--agent", "codex"], repo);
    expect(result.code).toBe(EXIT_OK);
    expect(result.stdout).toContain("updated .gitignore\n");
    expect(read(repo, ".gitignore")).toBe("dist\nnode_modules\ncoverage\nreports\n");
    expect(read(repo, "README.md")).toBe(files["README.md"]);
    expect(read(repo, "LICENSE")).toBe(files.LICENSE);
  });

  test.each([
    ["a Node project", { "package.json": NODE_MANIFEST, "src/a.js": "a\n" }, '"package.json", "src"'],
    ["a project in another language", { "go.mod": "module a\n" }, '"go.mod"'],
    ["one file init does not know", { "README.md": "r\n", "notes.txt": "n\n" }, '"notes.txt"'],
  ])("in %s writes no file at all and says what it found", async (_name, files, found) => {
    const repo = repoWith(files);
    const result = await runCli(["init", "--new", "--agent", "claude-code"], repo);
    expect(result).toEqual({
      code: EXIT_STOPPED,
      stdout: "",
      stderr: `pharn-loop: init --new writes a project only where there is no code, and found ${found}: run init without --new\n`,
    });
    expect(listed(repo)).toBe("");
  });

  test("init without --new writes no skeleton file, with code and without", async () => {
    for (const files of [{ "go.mod": "module a\n" }, { "README.md": "r\n" }]) {
      const repo = repoWith(files);
      expect((await runCli(["init", "--agent", "codex"], repo)).code).toBe(EXIT_OK);
      for (const path of SKELETON) expect(existsSync(join(repo.dir, path)), path).toBe(false);
    }
  });

  test("is offered by init where there is no code, and can follow it: each skill then suits a Node project", async () => {
    const repo = repoWith();
    expect((await runCli(["init", "--agent", "codex"], repo)).stdout).toContain(OFFER);
    const result = await runCli(["init", "--new", "--agent", "claude-code"], repo);
    expect(result.code).toBe(EXIT_OK);
    expect(result.stdout).toContain(`replaced ${CONFIG_PATH}\n`);
    expect(result.stdout).toContain(`updated ${CODEX_SKILL}\n`);
    expect(JSON.parse(read(repo, CONFIG_PATH)).agent).toBe("claude-code");
    expect((await runCli(["init", "--check"], repo)).code).toBe(EXIT_OK);
  });

  test("is not offered where there is code, or once the configuration is filled in", async () => {
    const code = repoWith({ "go.mod": "module a\n" });
    expect((await runCli(["init", "--agent", "codex"], code)).stdout).not.toContain("no code here yet");
    const filled = repoWith({ [CONFIG_PATH]: '{ "agent": "codex", "gate": ["make test"], "coverage": "c.info" }\n' });
    expect((await runCli(["init", "--agent", "codex"], filled)).stdout).not.toContain("no code here yet");
    // Filled in only in part, --new would refuse it too.
    const partly = repoWith();
    expect((await runCli(["init", "--agent", "codex"], partly)).stdout).toContain(OFFER);
    const config = { ...JSON.parse(read(partly, CONFIG_PATH)), coverage: "c.info" };
    write(partly, CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`);
    const again = await runCli(["init", "--agent", "codex"], partly);
    expect(again.stdout).toContain("fill in: gate in");
    expect(again.stdout).not.toContain("no code here yet");
  });

  test.each(["!coverage\n![r]eports/", "!**/**/coverage", "!/coverage/\n!coverag\\e", "!*"])(
    "leaves git ignoring what the first run writes where the .gitignore takes it back: %j",
    async (lines) => {
      const repo = repoWith({ ".gitignore": `node_modules\ncoverage\nreports\n${lines}\n` });
      expect((await runCli(["init", "--new", "--agent", "codex"], repo)).code).toBe(EXIT_OK);
      for (const path of ["coverage/lcov.info", "reports/junit.xml", "node_modules/x"]) write(repo, path, "x\n");
      expect(repo.git("status", "--porcelain", "--ignored")).toMatch(
        /^!! coverage\/\n!! node_modules\/\n!! reports\/$/m,
      );
    },
  );

  test("stops at a configuration a person edited, and at a .gitignore that is a link, before it writes a file", async () => {
    const edited = repoWith({ [CONFIG_PATH]: '{ "agent": "codex" }\n' });
    const refused = await runCli(["init", "--new", "--agent", "codex"], edited);
    expect(refused).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
    expect(refused.stderr).toContain(`${CONFIG_PATH} is yours to edit`);
    expect(listed(edited)).toBe("");

    const linked = repoWith();
    symlinkSync("README.md", join(linked.dir, ".gitignore"));
    const before = listed(linked);
    const link = await runCli(["init", "--new", "--agent", "codex"], linked);
    expect(link).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
    expect(link.stderr).toContain(".gitignore is a symbolic link");
    expect(listed(linked)).toBe(before);
  });
});

describe("a command file that is /pharn-loop already", () => {
  const COMMAND = ".claude/commands/pharn-loop.md";

  test("keeps the Claude Code skill from being installed over it, and init exits 1; --force installs it", async () => {
    const repo = repoWith({ [COMMAND]: "Another tool's /pharn-loop.\n" });
    const kept = await runCli(["init", "--agent", "claude-code"], repo);
    expect(kept.code).toBe(EXIT_STOPPED);
    expect(kept.stdout).toContain(
      `kept ${CLAUDE_SKILL}: ${COMMAND} is /pharn-loop already, and the skill would be started in its place; init --force installs it\n`,
    );
    expect(existsSync(join(repo.dir, CLAUDE_SKILL))).toBe(false);
    const forced = await runCli(["init", "--agent", "claude-code", "--force"], repo);
    expect(forced.code).toBe(EXIT_OK);
    expect(forced.stdout).toContain(`wrote ${CLAUDE_SKILL}\n`);
    expect(read(repo, COMMAND)).toBe("Another tool's /pharn-loop.\n");
  });
});

describe("a file changed by hand", () => {
  test("is kept and named, and init exits 1; --force replaces it", async () => {
    const repo = repoWith();
    await runCli(["init", "--agent", "claude-code"], repo);
    const mine = read(repo, CLAUDE_SKILL).replace("Tell the user what it says.", "Tell me.");
    write(repo, CLAUDE_SKILL, mine);
    const kept = await runCli(["init", "--agent", "claude-code"], repo);
    expect(kept.code).toBe(EXIT_STOPPED);
    expect(kept.stdout).toContain(`kept ${CLAUDE_SKILL}: changed by hand; init --force replaces it\n`);
    expect(read(repo, CLAUDE_SKILL)).toBe(mine);

    const forced = await runCli(["init", "--agent", "claude-code", "--force"], repo);
    expect(forced.code).toBe(EXIT_OK);
    expect(forced.stdout).toContain(`replaced ${CLAUDE_SKILL}\n`);
    expect(read(repo, CLAUDE_SKILL)).not.toBe(mine);
  });

  test("a person's own skill of that name, with no hash, is kept too", async () => {
    const repo = repoWith();
    write(repo, CODEX_SKILL, "---\nname: pharn-loop\ndescription: mine\n---\n\nMine.\n");
    const result = await runCli(["init", "--agent", "codex"], repo);
    expect(result.code).toBe(EXIT_STOPPED);
    expect(result.stdout).toContain(`kept ${CODEX_SKILL}: changed by hand`);
    // The files that were not changed by hand are written.
    expect(result.stdout).toContain(`wrote ${CODEX_POLICY}\n`);
  });

  test("the configuration is never replaced, even with --force", async () => {
    const repo = repoWith();
    await runCli(["init", "--agent", "claude-code"], repo);
    const mine = `${JSON.stringify({ agent: "claude-code", gate: ["make test"], coverage: "lcov.info" }, null, 2)}\n`;
    write(repo, CONFIG_PATH, mine);
    for (const argv of [["init"], ["init", "--force"]]) {
      const result = await runCli(argv, repo);
      expect(result.code).toBe(EXIT_OK);
      expect(result.stdout).toContain(`kept ${CONFIG_PATH}: yours to edit: init never replaces it\n`);
      expect(result.stdout).not.toContain("fill in:");
      expect(read(repo, CONFIG_PATH)).toBe(mine);
    }
  });

  test("a pin that is a range is kept unless --force", async () => {
    const manifest = NODE_MANIFEST.replace(
      '"private": true',
      '"private": true,\n  "devDependencies": { "pharn-loop": "^0.1.0" }',
    );
    const repo = repoWith({ "package.json": manifest });
    const kept = await runCli(["init", "--agent", "codex"], repo);
    expect(kept.code).toBe(EXIT_STOPPED);
    expect(kept.stdout).toContain('kept package.json: devDependencies holds pharn-loop "^0.1.0", not an exact version');
    expect(read(repo, "package.json")).toBe(manifest);
    const forced = await runCli(["init", "--agent", "codex", "--force"], repo);
    expect(forced.code).toBe(EXIT_OK);
    expect(JSON.parse(read(repo, "package.json")).devDependencies).toEqual({ "pharn-loop": version });
  });
});

describe("nothing outside the repository", () => {
  test("the home and state directories and the repository's parent are as they were", async () => {
    const repo = repoWith({ "package.json": NODE_MANIFEST });
    const homes = mkdtempSync(join(tmpdir(), "pharn-loop-init-homes-"));
    onTestFinished(() => rmSync(homes, { recursive: true, force: true }));
    const dirs = ["home", "config", "state", "codex"].map((name) => join(homes, name));
    for (const dir of dirs) mkdirSync(dir);
    const [home, config, state, codex] = dirs as [string, string, string, string];
    const env = { ...repo.env, HOME: home, XDG_CONFIG_HOME: config, XDG_STATE_HOME: state, CODEX_HOME: codex };
    const parent = dirname(repo.dir);
    const before = readdirSync(parent).sort();
    const result = await runCli(["init", "--agent", "claude-code", "--agent", "codex"], repo, env);
    expect(result.code).toBe(EXIT_OK);
    for (const dir of dirs) expect(readdirSync(dir), dir).toEqual([]);
    expect(readdirSync(parent).sort()).toEqual(before);
  });

  test("a directory that is a symbolic link to outside the repository refuses init, and nothing is written", async () => {
    const repo = repoWith();
    const outside = mkdtempSync(join(tmpdir(), "pharn-loop-init-outside-"));
    onTestFinished(() => rmSync(outside, { recursive: true, force: true }));
    symlinkSync(outside, join(repo.dir, ".claude"));
    const result = await runCli(["init", "--agent", "claude-code"], repo);
    expect(result).toEqual({
      code: EXIT_STOPPED,
      stdout: "",
      stderr: "pharn-loop: .claude is a symbolic link: init writes no file through one\n",
    });
    expect(readdirSync(outside)).toEqual([]);
    expect(repo.git("status", "--porcelain", "--untracked-files=all")).toBe("?? .claude\n");
  });

  test("a symbolic link on another agent's path does not stop init for this one", async () => {
    const repo = repoWith();
    const outside = mkdtempSync(join(tmpdir(), "pharn-loop-init-outside-"));
    onTestFinished(() => rmSync(outside, { recursive: true, force: true }));
    symlinkSync(outside, join(repo.dir, ".claude"));
    const result = await runCli(["init", "--agent", "codex"], repo);
    expect(result.code).toBe(EXIT_OK);
    expect(readdirSync(outside)).toEqual([]);
  });

  test("a file that is a symbolic link refuses init", async () => {
    const repo = repoWith();
    const outside = mkdtempSync(join(tmpdir(), "pharn-loop-init-outside-"));
    onTestFinished(() => rmSync(outside, { recursive: true, force: true }));
    writeFileSync(join(outside, "loop.json"), "{}\n");
    mkdirSync(join(repo.dir, ".pharn"));
    symlinkSync(join(outside, "loop.json"), join(repo.dir, CONFIG_PATH));
    const result = await runCli(["init", "--agent", "codex"], repo);
    expect(result.code).toBe(EXIT_STOPPED);
    expect(result.stderr).toBe(`pharn-loop: ${CONFIG_PATH} is a symbolic link: init writes no file through one\n`);
    expect(readFileSync(join(outside, "loop.json"), "utf8")).toBe("{}\n");
  });

  test("without --agent, a skill found only through a symbolic link is another agent's, and init goes on", async () => {
    const repo = repoWith();
    expect((await runCli(["init", "--agent", "codex"], repo)).code).toBe(EXIT_OK);
    // One skills directory for both agents, as a repository that shares its skills has it.
    mkdirSync(join(repo.dir, ".claude"));
    symlinkSync(join("..", ".agents", "skills"), join(repo.dir, ".claude", "skills"));
    expect(existsSync(join(repo.dir, CLAUDE_SKILL))).toBe(true);
    const again = await runCli(["init"], repo);
    expect(again.stderr).toBe("");
    expect(again.code).toBe(EXIT_OK);
    expect(again.stdout).toContain(`unchanged ${CODEX_SKILL}\n`);
    expect(again.stdout).not.toContain("claude-code");
    const check = await runCli(["init", "--check"], repo);
    expect(check.stderr).toBe("");
    expect(check.stdout).not.toContain(".claude");
  });
});

describe("a file init cannot write", () => {
  test("a file where a directory has to be refuses init before anything is written", async () => {
    const repo = repoWith({ "package.json": NODE_MANIFEST });
    write(repo, ".claude", "not a directory\n");
    const result = await runCli(["init", "--agent", "claude-code"], repo);
    expect(result).toEqual({
      code: EXIT_STOPPED,
      stdout: "",
      stderr: `pharn-loop: .claude is not a directory: init cannot write ${CLAUDE_SKILL}\n`,
    });
    expect(repo.git("status", "--porcelain", "--untracked-files=all")).toBe("?? .claude\n");
  });

  test("a directory where a file goes refuses init before anything is written", async () => {
    const repo = repoWith();
    mkdirSync(join(repo.dir, CODEX_SKILL), { recursive: true });
    const result = await runCli(["init", "--agent", "codex"], repo);
    expect(result).toEqual({
      code: EXIT_STOPPED,
      stdout: "",
      stderr: `pharn-loop: ${CODEX_SKILL} is a directory: init writes a file there\n`,
    });
    expect(repo.git("status", "--porcelain", "--untracked-files=all")).toBe("");
  });

  test("a write that fails names its file, after the lines of the files written before it", async () => {
    const repo = repoWith({ "package.json": NODE_MANIFEST });
    // A temporary file of this process's name, there already: init creates its own or none, so this write fails.
    const temporary = `${CLAUDE_SKILL}.${process.pid}.tmp`;
    write(repo, temporary, "someone else's\n");
    const result = await runCli(["init", "--agent", "claude-code"], repo);
    expect(result.code).toBe(EXIT_STOPPED);
    expect(result.stdout).toBe(
      `wrote ${CONFIG_PATH}\npinned pharn-loop ${version} in package.json: run your package manager's install\n`,
    );
    expect(result.stderr).toMatch(
      new RegExp(`^pharn-loop: cannot write ${CLAUDE_SKILL.replaceAll(".", "\\.")}: EEXIST.+\\n$`),
    );
    expect(JSON.parse(read(repo, "package.json")).devDependencies).toEqual({ "pharn-loop": version });
    // The file that was there is left as it is, and no skill is installed.
    expect(read(repo, temporary)).toBe("someone else's\n");
    expect(existsSync(join(repo.dir, CLAUDE_SKILL))).toBe(false);
  });

  test("a temporary file that is a symbolic link is not written through", async () => {
    const repo = repoWith();
    const outside = mkdtempSync(join(tmpdir(), "pharn-loop-init-outside-"));
    onTestFinished(() => rmSync(outside, { recursive: true, force: true }));
    writeFileSync(join(outside, "target"), "outside\n");
    mkdirSync(join(repo.dir, ".pharn"));
    symlinkSync(join(outside, "target"), join(repo.dir, `${CONFIG_PATH}.${process.pid}.tmp`));
    const result = await runCli(["init", "--agent", "codex"], repo);
    expect(result.code).toBe(EXIT_STOPPED);
    expect(result.stderr).toMatch(
      new RegExp(`^pharn-loop: cannot write ${CONFIG_PATH.replaceAll(".", "\\.")}: EEXIST`),
    );
    expect(readFileSync(join(outside, "target"), "utf8")).toBe("outside\n");
    expect(existsSync(join(repo.dir, CONFIG_PATH))).toBe(false);
  });
});

describe("init --check", () => {
  /** A Node project set up by init, the coverage report filled in. */
  async function ready(): Promise<FixtureRepo> {
    const repo = repoWith({ "package.json": NODE_MANIFEST });
    await runCli(["init", "--agent", "claude-code"], repo);
    const config = JSON.parse(read(repo, CONFIG_PATH));
    write(repo, CONFIG_PATH, `${JSON.stringify({ ...config, coverage: "coverage/lcov.info" }, null, 2)}\n`);
    return repo;
  }

  test("exits 0 when the files are as this version writes them, and writes nothing", async () => {
    const repo = await ready();
    const status = repo.git("status", "--porcelain", "--untracked-files=all");
    const result = await runCli(["init", "--check"], repo);
    expect(result).toEqual({
      code: EXIT_OK,
      stdout: `init --check: the files are as pharn-loop ${version} writes them\n`,
      stderr: "",
    });
    expect(repo.git("status", "--porcelain", "--untracked-files=all")).toBe(status);
  });

  test.each([
    [
      "a skill changed by hand",
      (repo: FixtureRepo) => write(repo, CLAUDE_SKILL, `${read(repo, CLAUDE_SKILL)}more\n`),
      `differs ${CLAUDE_SKILL}: changed by hand`,
    ],
    [
      "a value still to fill in",
      (repo: FixtureRepo) =>
        write(repo, CONFIG_PATH, read(repo, CONFIG_PATH).replace('"coverage/lcov.info"', `"${FILL_IN}x"`)),
      `fill in: coverage in ${CONFIG_PATH}`,
    ],
    [
      "a pin that is a range",
      (repo: FixtureRepo) =>
        write(repo, "package.json", read(repo, "package.json").replace(`"${version}"`, '"^0.0.0"')),
      'differs package.json: devDependencies holds pharn-loop "^0.0.0"',
    ],
    [
      "a pin of an older version",
      (repo: FixtureRepo) =>
        write(repo, "package.json", read(repo, "package.json").replace(`"${version}"`, '"0.0.0-old"')),
      `not pinned pharn-loop ${version} in package.json`,
    ],
    [
      "a pin of a newer version",
      (repo: FixtureRepo) =>
        write(repo, "package.json", read(repo, "package.json").replace(`"${version}"`, '"999.0.0"')),
      `differs package.json: devDependencies holds pharn-loop "999.0.0", newer than this ${version}`,
    ],
    [
      "a configuration that is not valid",
      (repo: FixtureRepo) => write(repo, CONFIG_PATH, '{ "maxIter": 0 }\n'),
      `${CONFIG_PATH}: maxIter: takes 1 to 100, not 0`,
    ],
    ["no configuration", (repo: FixtureRepo) => rmSync(join(repo.dir, CONFIG_PATH)), `missing ${CONFIG_PATH}`],
  ])("exits 1 on %s, names it and writes nothing", async (_name, change, line) => {
    const repo = await ready();
    change(repo);
    const status = repo.git("status", "--porcelain", "--untracked-files=all");
    const files = [CONFIG_PATH, "package.json", CLAUDE_SKILL].map((path) => {
      try {
        return read(repo, path);
      } catch {
        return null;
      }
    });
    const result = await runCli(["init", "--check"], repo);
    expect(result.code).toBe(EXIT_STOPPED);
    expect(result.stdout).toContain(line);
    expect(repo.git("status", "--porcelain", "--untracked-files=all")).toBe(status);
    expect(
      [CONFIG_PATH, "package.json", CLAUDE_SKILL].map((path) => {
        try {
          return read(repo, path);
        } catch {
          return null;
        }
      }),
    ).toEqual(files);
  });

  test("a skill of an agent named but not installed is missing", async () => {
    const repo = await ready();
    const result = await runCli(["init", "--check", "--agent", "codex"], repo);
    expect(result.code).toBe(EXIT_STOPPED);
    expect(result.stdout).toContain(`missing ${CODEX_SKILL}\n`);
  });

  test("a configuration init wrote is valid against the schema", async () => {
    const repo = await ready();
    expect(readConfig(read(repo, CONFIG_PATH))).toHaveProperty("values");
  });
});

describe("init refuses", () => {
  test("outside a git work tree", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pharn-loop-init-nogit-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const result = await runCli(["init", "--agent", "codex"], dir, {
      ...isolatedGitEnv(),
      GIT_CEILING_DIRECTORIES: dirname(dir),
    });
    const why = `not inside a git work tree: no git repository at ${realpathSync(dir)} or above it`;
    expect(result).toEqual({ code: EXIT_STOPPED, stdout: "", stderr: `pharn-loop: ${why}\n` });
    expect(readdirSync(dir)).toEqual([]);
  });

  /** A directory beside `repo` whose `.git` file names a bare clone of it in `.bare`, as a common layout for worktrees. */
  function bareLayout(repo: FixtureRepo): string {
    const project = join(dirname(repo.dir), "project");
    repo.git("clone", "--quiet", "--bare", repo.dir, join(project, ".bare"));
    writeFileSync(join(project, ".git"), "gitdir: ./.bare\n");
    return project;
  }

  /** Where git finds a repository and no work tree: where init runs, what it adds to the environment, and what is bare. */
  const BARE: [string, (repo: FixtureRepo) => { cwd: string; bare: string; set?: NodeJS.ProcessEnv }][] = [
    [
      "a .git file that names a bare repository",
      (repo) => {
        const project = bareLayout(repo);
        return { cwd: project, bare: join(project, ".bare") };
      },
    ],
    [
      "the same once git sparse-checkout moved the setting to config.worktree",
      (repo) => {
        const project = bareLayout(repo);
        repo.git("-C", project, "worktree", "add", "--quiet", "--detach", "linked");
        repo.git("-C", join(project, "linked"), "sparse-checkout", "set", "src");
        return { cwd: project, bare: join(project, ".bare") };
      },
    ],
    [
      "a .git whose own configuration says bare",
      (repo) => {
        repo.git("config", "core.bare", "true");
        return { cwd: repo.dir, bare: join(repo.dir, ".git") };
      },
    ],
    [
      "a GIT_DIR that names a bare repository",
      (repo) => {
        const bare = join(dirname(repo.dir), "bare.git");
        repo.git("clone", "--quiet", "--bare", repo.dir, bare);
        return { cwd: repo.home, bare, set: { GIT_DIR: bare } };
      },
    ],
  ];

  test.each(BARE)("a bare repository, where nothing could be committed: %s", async (_name, make) => {
    const repo = repoWith();
    const { cwd, bare, set } = make(repo);
    const before = readdirSync(cwd).sort();
    expect(() =>
      execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, env: { ...repo.env, ...set }, stdio: "pipe" }),
    ).toThrow("this operation must be run in a work tree");
    const result = await runCli(["init", "--agent", "codex"], cwd, { ...repo.env, ...set });
    const stderr = `pharn-loop: not inside a git work tree: ${bare} is a bare repository\n`;
    expect(result).toEqual({ code: EXIT_STOPPED, stdout: "", stderr });
    expect(readdirSync(cwd).sort()).toEqual(before);
  });

  test("not a worktree of a bare repository, a checkout whose git directory is elsewhere, or a work tree beside a bare one", async () => {
    const repo = repoWith();
    const top = dirname(repo.dir);
    const project = bareLayout(repo);
    repo.git("-C", project, "worktree", "add", "--quiet", "--detach", "linked");
    repo.git("init", "--quiet", `--separate-git-dir=${join(top, "apart")}`, join(top, "separate"));
    mkdirSync(join(top, "beside"));
    const places: [string, NodeJS.ProcessEnv][] = [
      [join(project, "linked"), {}],
      [join(top, "separate"), {}],
      [join(top, "beside"), { GIT_DIR: join(project, ".bare"), GIT_WORK_TREE: join(top, "beside") }],
    ];
    for (const [dir, set] of places) {
      const result = await runCli(["init", "--agent", "codex"], dir, { ...repo.env, ...set });
      expect(result, dir).toMatchObject({ code: EXIT_OK, stderr: "" });
      expect(existsSync(join(dir, CONFIG_PATH)), dir).toBe(true);
    }
  });

  test("a directory on another file system than the .git above it, unless git is told to go on across it", async () => {
    const repo = repoWith();
    const cwd = join(repo.dir, "mnt/project");
    mkdirSync(cwd, { recursive: true });
    mounted.at = join(repo.dir, "mnt");
    onTestFinished(() => {
      mounted.at = null;
    });
    const why = `not inside a git work tree: ${repo.dir}, which holds .git, is on another file system`;
    const refused = await runCli(["init", "--agent", "codex"], cwd, repo.env);
    expect(refused).toEqual({ code: EXIT_STOPPED, stdout: "", stderr: `pharn-loop: ${why}\n` });
    expect(existsSync(join(repo.dir, CONFIG_PATH))).toBe(false);
    const env = { ...repo.env, GIT_DISCOVERY_ACROSS_FILESYSTEM: "1" };
    expect(await runCli(["init", "--agent", "codex"], cwd, env)).toMatchObject({ code: EXIT_OK, stderr: "" });
    expect(existsSync(join(repo.dir, CONFIG_PATH))).toBe(true);
  });

  test("with no --agent and no skill installed", async () => {
    const repo = repoWith();
    const result = await runCli(["init"], repo);
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.stderr).toContain("pharn-loop: init needs --agent claude-code or --agent codex\n");
    expect(repo.git("status", "--porcelain", "--untracked-files=all")).toBe("");
  });

  test("a package.json that is not JSON, and writes nothing", async () => {
    const repo = repoWith({ "package.json": "{ not json" });
    const result = await runCli(["init", "--agent", "codex"], repo);
    expect(result).toEqual({ code: EXIT_STOPPED, stdout: "", stderr: "pharn-loop: package.json is not JSON\n" });
    expect(repo.git("status", "--porcelain", "--untracked-files=all")).toBe("");
  });
});
