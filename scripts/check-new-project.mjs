// Runs the commands of docs/quick-start.md, "Start a new project", from an empty directory to a green run (CORE-1925). The
// commands are read from the page and run as they are, so the page and this check cannot drift apart.
//
// `npx pharn-loop` and the version `init` pins have to be this checkout's, which no registry may have yet. So the script packs
// it, as check-pack.mjs does, and serves the tarball from a registry of its own on 127.0.0.1, which sends npm to
// registry.npmjs.org for every other package.
//
// A script plays the agent (test/support/fake-agent.mjs), so no model is called. It reaches nothing of the person who runs it:
// git's configuration, the npm cache, the state home and the account's home, which `host accept` writes to, are in a
// temporary directory. With --real the agent on the PATH is started instead: only new-project-run.yml does that, on a VM.
// `--out <dir>`, a new directory, is where it all happens then, and it is kept: the record of a run is made from it.
// Run from the repo root, after a build: node scripts/check-new-project.mjs [--agent claude-code|codex --real --out <dir>]
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { devNull, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const PAGE = "docs/quick-start.md";
const HEADING = "## Start a new project";
const PROJECT = "my-project";
const NPM = "https://registry.npmjs.org";
/** The longest the commands may take with a script as the agent, and with a real one. */
const LIMIT_MS = 5 * 60_000;
const REAL_LIMIT_MS = 120 * 60_000;

/** The one shell block under the page's heading for a new project. Throws when there is none, or more than one. */
export function commandsOf(page) {
  const start = page.indexOf(`\n${HEADING}\n`);
  if (start === -1) throw new Error(`${PAGE} has no section "${HEADING}"`);
  const [section] = page.slice(start + HEADING.length + 2).split(/^## /m);
  const blocks = [...section.matchAll(/^```(?:bash|sh)\n([\s\S]*?)^```$/gm)].map(([, block]) => block);
  if (blocks.length !== 1) throw new Error(`"${HEADING}" of ${PAGE} has ${blocks.length} shell blocks, not one`);
  return blocks[0];
}

/** The page's commands for `agent`: its own name is the only thing that changes. */
export function commandsFor(commands, agent) {
  const named = "--agent claude-code";
  if (commands.split(named).length !== 2) throw new Error(`the commands do not name ${named} once`);
  return commands.replace(named, `--agent ${agent}`);
}

/** The answer of the registry for this package: `manifest`, a parsed package.json, as its one and latest version. */
export function packument(manifest, tarball, url) {
  const integrity = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
  const { name, version } = manifest;
  return {
    name,
    "dist-tags": { latest: version },
    versions: { [version]: { ...manifest, dist: { tarball: url, integrity } } },
  };
}

/** Starts the registry, and gives its address and how to end it. */
async function startRegistry(manifest, tarball) {
  const server = createServer((request, response) => {
    if (request.url === `/${manifest.name}`) {
      const url = `http://127.0.0.1:${server.address().port}/${manifest.name}.tgz`;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(packument(manifest, tarball, url)));
    } else if (request.url === `/${manifest.name}.tgz`) {
      response.end(tarball);
    } else {
      response.writeHead(302, { location: `${NPM}${request.url}` }).end();
    }
  });
  await new Promise((ready, failed) => server.once("error", failed).listen(0, "127.0.0.1", ready));
  const close = () => {
    server.closeAllConnections();
    server.close();
  };
  return { url: `http://127.0.0.1:${server.address().port}`, close };
}

/** Runs the shell commands in `cwd`, showing and keeping what they print, and kills all they started at `limitMs`. */
async function runCommands(commands, cwd, env, limitMs) {
  // A process group of their own, so that a limit reached leaves none of them.
  const child = spawn("sh", ["-e", "-c", commands], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const [stream, to] of [
    [child.stdout, process.stdout],
    [child.stderr, process.stderr],
  ]) {
    stream.setEncoding("utf8").on("data", (text) => {
      output += text;
      to.write(text);
    });
  }
  const timer = setTimeout(() => process.kill(-child.pid, "SIGKILL"), limitMs);
  try {
    const code = await new Promise((done, failed) => child.once("error", failed).once("close", done));
    return { code, output };
  } finally {
    clearTimeout(timer);
  }
}

function must(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: LIMIT_MS, ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed:\n${result.stdout}${result.stderr}`);
  return result.stdout;
}

const word = (text) => `'${text.replaceAll("'", `'\\''`)}'`;

/** What the script that plays the agent writes in its test turn and in its build turn: the task of the page. */
const TURNS = [
  {
    steps: [
      {
        write: "test/slugify.test.js",
        content:
          'import { expect, test } from "vitest";\nimport { slugify } from "../src/slugify.js";\n\n' +
          'test("joins the words with single hyphens", () => {\n  expect(slugify("A  new Project")).toBe("a-new-project");\n});\n',
      },
    ],
  },
  {
    steps: [
      {
        write: "src/slugify.js",
        content: 'export const slugify = (text) => text.trim().toLowerCase().split(/\\s+/).join("-");\n',
      },
    ],
  },
];

/** Writes a `claude` that plays TURNS into `work`, and gives what has to be set for it. */
function scriptedAgent(work, path) {
  const bin = join(work, "bin");
  mkdirSync(bin);
  const scenario = join(work, "scenario.json");
  writeFileSync(scenario, JSON.stringify({ turns: TURNS }));
  const agent = fileURLToPath(new URL("../test/support/fake-agent.mjs", import.meta.url));
  const line = [process.execPath, agent, "claude"].map(word).join(" ");
  writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec ${line} "$@"\n`, { mode: 0o755 });
  // `host accept` writes to the account's home, which only this file, preloaded in each Node process, can move.
  const home = new URL("../test/support/account-home.mjs", import.meta.url).href;
  mkdirSync(join(work, "home"));
  return {
    PATH: `${bin}${delimiter}${path}`,
    FAKE_AGENT_SCENARIO: scenario,
    NODE_OPTIONS: `--import=${home}`,
    PHARN_LOOP_TEST_ACCOUNT_HOME: join(work, "home"),
  };
}

/** Throws unless the commands ended with a green run that began with a red test, left as one commit on its own branch. */
function checkRun(output, project, real) {
  const lineOf = (name) => new RegExp(`^${name}: (.*)$`, "m").exec(output)?.[1] ?? "";
  if (!lineOf("stop").startsWith("green (gate-passed)"))
    throw new Error(`the run did not end green: ${lineOf("stop")}`);
  // What a real agent makes of the task is its own: only the gate judges it.
  if (!real && !lineOf("testFirst").startsWith("red")) {
    throw new Error(`the run did not start with a red test: testFirst: ${lineOf("testFirst")}`);
  }
  const git = (...args) => must("git", args, { cwd: project }).trim();
  const [branch, squash] = [lineOf("branch"), lineOf("squash")];
  if (git("rev-parse", `refs/heads/${branch}`) !== squash) throw new Error(`the branch ${branch} is not at ${squash}`);
  if (git("rev-parse", `${squash}^`) !== git("rev-parse", "HEAD")) throw new Error("the run is not one commit on HEAD");
  const files = git("diff", "--name-only", "HEAD", squash);
  if (!real && files !== "src/slugify.js\ntest/slugify.test.js")
    throw new Error(`the run changed other files:\n${files}`);
  const left = git("status", "--porcelain");
  if (left !== "") throw new Error(`the checkout is not clean:\n${left}`);
}

async function main() {
  const { values } = parseArgs({
    options: { agent: { type: "string" }, real: { type: "boolean" }, out: { type: "string" } },
  });
  const { agent = "claude-code", real = false } = values;
  if (!["claude-code", "codex"].includes(agent) || (agent === "codex" && !real)) {
    throw new Error("usage: check-new-project.mjs [--agent claude-code|codex --real] [--out <dir>]");
  }
  if (real && process.env.RUNNER_ENVIRONMENT !== "github-hosted") {
    throw new Error("--real starts an agent that this script does not contain: only on a GitHub-hosted runner");
  }
  if (!existsSync("dist/bin.js")) throw new Error("dist/bin.js is missing: run pnpm build first");
  const commands = commandsFor(commandsOf(readFileSync(PAGE, "utf8")), agent);
  const manifest = JSON.parse(readFileSync("package.json", "utf8"));
  // Not recursive: a directory that is there holds something else.
  if (values.out !== undefined) mkdirSync(values.out);
  const work = realpathSync(values.out ?? mkdtempSync(join(tmpdir(), "pharn-loop-new-project-")));
  let registry = null;
  try {
    const npmEnv = { npm_config_cache: join(work, "npm-cache"), npm_config_update_notifier: "false" };
    // `pnpm run` puts this checkout's programs on the PATH, its vitest too: the project has to bring its own.
    const PATH = process.env.PATH.split(delimiter)
      .filter((dir) => !dir.includes("node_modules"))
      .join(delimiter);
    // Nor do the npm settings pnpm hands on, or a person's own, count here.
    const own = Object.entries(process.env).filter(([name]) => !/^npm_/i.test(name));
    const env = { ...Object.fromEntries(own), ...npmEnv, npm_config_userconfig: devNull, PATH };
    const [{ filename }] = JSON.parse(must("npm", ["pack", "--json", "--pack-destination", work], { env }));
    registry = await startRegistry(manifest, readFileSync(join(work, filename)));
    const gitConfig = join(work, "gitconfig");
    writeFileSync(
      gitConfig,
      "[user]\n\tname = New project\n\temail = new-project@localhost\n[init]\n\tdefaultBranch = main\n",
    );
    Object.assign(env, {
      npm_config_registry: registry.url,
      GIT_CONFIG_GLOBAL: gitConfig,
      GIT_CONFIG_NOSYSTEM: "1",
      XDG_STATE_HOME: join(work, "state"),
      ...(real ? {} : scriptedAgent(work, PATH)),
    });
    console.log(`the commands of ${PAGE}, "${HEADING.slice(3)}":\n\n${commands}`);
    const started = Date.now();
    const { code, output } = await runCommands(commands, work, env, real ? REAL_LIMIT_MS : LIMIT_MS);
    const project = join(work, PROJECT);
    if (code !== 0) throw new Error(`the commands exited ${code}`);
    checkRun(output, project, real);
    console.log(
      `\ncheck-new-project: a green run from an empty directory in ${Math.round((Date.now() - started) / 1000)} s`,
    );
  } finally {
    registry?.close();
    if (values.out === undefined) rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`check-new-project: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
