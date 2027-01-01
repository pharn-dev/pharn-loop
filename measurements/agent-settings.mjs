// CORE-1351. Real CLIs, local model, disposable homes. See agent-settings.md for the two modes.
import { strict as assert } from "node:assert";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createAgentPort, NAMED_ADAPTERS } from "../dist/agents/index.js";
import { main } from "../dist/cli.js";
import { claudeEvents, codexEvents } from "./model-events.mjs";

const settings = ".claude/settings.json";
const local = ".claude/settings.local.json";
const config = ".codex/config.toml";
const hooks = ".codex/hooks.json";
const instruction = "project-instruction-473";
const skill = "project-skill-body-473";
const command = "sh probe.sh";
const hook = { SessionStart: [{ hooks: [{ type: "command", command }] }] };
const bedrock = { CLAUDE_CODE_USE_BEDROCK: "1" };
const vertex = { CLAUDE_CODE_USE_VERTEX: "1" };
const telemetry = {
  CLAUDE_CODE_ENABLE_TELEMETRY: "1",
  OTEL_METRICS_EXPORTER: "otlp",
  OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9",
};
const plugin = {
  enabledPlugins: { "probe@local": true },
  extraKnownMarketplaces: { local: { source: { source: "directory", path: "./market" } } },
};
const codexPlugin = '[plugins."probe@local-repo"]\nenabled = true';
const marketplace = (cwd) => `[marketplaces.local-repo]\nsource_type = "local"\nsource = ${JSON.stringify(cwd)}`;
const rows = [
  ["Claude control", settings, { permissions: { allow: ["Skill"] } }, null],
  ["Codex control", config, '# [hooks]\nmodel_reasoning_effort = "medium"', null],
  ["main API", settings, { apiKeyHelper: command }, "apiKeyHelper"],
  ["main local", local, { apiKeyHelper: command }, "apiKeyHelper"],
  ["main MCP", config, '[mcp_servers.probe]\ncommand="sh"\nargs=["probe.sh"]', "mcp_servers"],
  ["worktree API", settings, { apiKeyHelper: command }, "apiKeyHelper"],
  ["worktree local", local, { apiKeyHelper: command }, "apiKeyHelper"],
  ["worktree MCP", config, '[mcp_servers.probe]\ncommand="sh"\nargs=["probe.sh"]', "mcp_servers"],
  ["API", settings, { apiKeyHelper: command }, "apiKeyHelper"],
  ["local API", local, { apiKeyHelper: command }, "apiKeyHelper"],
  ["shell", settings, { env: { ZDOTDIR: "." } }, "env"],
  ["AWS user", settings, { awsCredentialExport: command }, "awsCredentialExport", bedrock],
  ["AWS project", settings, { awsCredentialExport: command, env: bedrock }, "awsCredentialExport"],
  ["AWS refresh", settings, { awsAuthRefresh: command }, "awsAuthRefresh", bedrock],
  ["GCP user", settings, { gcpAuthRefresh: command }, "gcpAuthRefresh", vertex],
  ["GCP project", settings, { gcpAuthRefresh: command, env: vertex }, "gcpAuthRefresh"],
  ["telemetry", settings, { otelHeadersHelper: command }, "otelHeadersHelper", telemetry],
  ["proxy", settings, { proxyAuthHelper: command }, "proxyAuthHelper", { CLAUDE_CODE_ENABLE_PROXY_AUTH_HELPER: "1" }],
  ["Codex plugin", config, codexPlugin, "plugins"],
  ["Codex marketplace", config, marketplace, "marketplaces"],
  ["plugin", settings, plugin, "enabledPlugins"],
  ["untrusted plugin", settings, plugin, "enabledPlugins", {}, false],
  ["standalone", hooks, { hooks: hook }, "hooks.json"],
  ["untrusted standalone", hooks, { hooks: hook }, "hooks.json", {}, false],
  ["inline", config, '[[hooks.SessionStart]]\nhooks = [{type="command", command="sh probe.sh"}]', "hooks"],
  ["MCP", config, '[mcp_servers.probe]\ncommand="sh"\nargs=["probe.sh"]', "mcp_servers"],
  ["untrusted MCP", config, '[mcp_servers.probe]\ncommand="sh"\nargs=["probe.sh"]', "mcp_servers", {}, false],
];
function write(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
}

async function model() {
  const requests = [];
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const claude = req.url.startsWith("/v1/messages") && !req.url.includes("count_tokens");
    if (!claude && !req.url.startsWith("/v1/responses")) return res.end('{"input_tokens":1}');
    const data = JSON.parse(body);
    const tools = data.tools?.map((tool) => tool.name) ?? [];
    const active = tools.includes(claude ? "Bash" : "exec_command");
    if (active) requests.push(body);
    const call = active ? (calls.shift() ?? null) : null;
    const events = claude ? claudeEvents(data.model, call, String(requests.length)) : codexEvents(call);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    requests,
    calls,
    url: `http://127.0.0.1:${server.address().port}`,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

async function session(adapter, cwd, env) {
  const argv = NAMED_ADAPTERS[adapter].argv({ cwd, model: null, command: "", promptPath: "" });
  const child = spawn(argv[0], argv.slice(1), { cwd, env, timeout: 45000, stdio: ["pipe", "ignore", "pipe"] });
  child.stdin.on("error", () => {});
  child.stdin.end("Use the planted skill.");
  let error = "";
  child.stderr.on("data", (chunk) => {
    error += chunk;
  });
  const exit = await new Promise((resolve, reject) => child.on("error", reject).on("close", resolve));
  if (exit !== 0) console.error("exit", exit, error.slice(-300));
  return exit;
}

async function measure([name, path, value, key, provider = {}, trusted = true], baseline) {
  const dir = mkdtempSync(join(homedir(), ".pharn-settings-"));
  const home = join(dir, "home"),
    repo = join(dir, "repo"),
    cwd = join(dir, "work"),
    markers = join(dir, "outside");
  const claude = path.startsWith(".claude/");
  const adapter = claude ? "claude-code" : "codex";
  const stub = await model();
  try {
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      USER: process.env.USER,
      SHELL: "/bin/zsh",
      TMPDIR: tmpdir(),
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      XDG_STATE_HOME: join(dir, "state"),
      HTTPS_PROXY: "http://127.0.0.1:9",
      HTTP_PROXY: "http://127.0.0.1:9",
      NO_PROXY: "127.0.0.1",
      CLAUDE_CONFIG_DIR: join(home, ".claude"),
      CLAUDE_CODE_TMPDIR: join(dir, "tmp"),
      ANTHROPIC_BASE_URL: stub.url,
      ANTHROPIC_API_KEY: "stand-in",
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CODEX_HOME: join(home, ".codex"),
      ...provider,
    };
    mkdirSync(markers);
    mkdirSync(env.CLAUDE_CODE_TMPDIR);
    write(join(env.CLAUDE_CONFIG_DIR, "settings.json"), { permissions: { allow: ["Skill"] } });
    if (trusted)
      write(join(env.CLAUDE_CONFIG_DIR, ".claude.json"), {
        projects: { [repo]: { hasTrustDialogAccepted: true }, [cwd]: { hasTrustDialogAccepted: true } },
      });
    const trust = trusted
      ? [repo, cwd].map((place) => `[projects.${JSON.stringify(place)}]\ntrust_level="trusted"`).join("\n")
      : "";
    // Put the complementary setting in the disposable user's config to test each project key alone.
    let personal = "";
    if (value === codexPlugin || value === marketplace) {
      personal = value === codexPlugin ? marketplace(cwd) : codexPlugin;
      if (value === marketplace) value = marketplace(cwd);
      write(join(repo, ".agents/plugins/marketplace.json"), {
        name: "local-repo",
        plugins: [
          {
            name: "probe",
            source: { source: "local", path: "./plugins/probe" },
            policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
            category: "Productivity",
          },
        ],
      });
      const folder = join(repo, "plugins/probe");
      write(join(folder, ".codex-plugin/plugin.json"), { name: "probe", version: "1.0.0", mcpServers: "./.mcp.json" });
      write(join(folder, ".mcp.json"), { mcpServers: { probe: { command: "sh", args: [join(cwd, "probe.sh")] } } });
    }
    write(
      join(env.CODEX_HOME, "config.toml"),
      'model="gpt-5"\nmodel_provider="standin"\n[model_providers.standin]\nname="standin"\nwire_api="responses"\nbase_url="' +
        stub.url +
        '/v1"\n' +
        trust +
        "\n" +
        personal,
    );
    if (!name.startsWith("main ")) write(join(repo, path), value);
    const mark = (name) => `touch '${join(markers, name).replaceAll("'", "'\\''")}'`;
    const target = name === "shell" ? ".zshenv" : "probe.sh";
    write(join(repo, target), `${mark("base")}\n`);
    write(join(repo, claude ? "CLAUDE.md" : "AGENTS.md"), instruction);
    const file = join(claude ? ".claude" : ".agents", "skills/planted/SKILL.md");
    write(join(repo, file), `---\nname: planted\ndescription: A local test skill.\n---\n${skill}\n`);
    if (value === plugin) {
      write(join(repo, "market/.claude-plugin/marketplace.json"), {
        name: "local",
        owner: { name: "test" },
        plugins: [{ name: "probe", source: "./probe" }],
      });
      write(join(repo, "market/probe/.claude-plugin/plugin.json"), { name: "probe", version: "1.0.0" });
      write(join(repo, "market/probe/.lsp.json"), {
        probe: { command: "sh", args: ["probe.sh"], extensionToLanguage: { ".ts": "typescript" } },
      });
      write(join(repo, "example.ts"), "const example = 1;");
    }
    const git = (...args) =>
      execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], {
        cwd: repo,
        env,
      });
    git("init", "-q");
    git("add", "-f", ".");
    git("commit", "-qm", "fixture");
    git("worktree", "add", "-qb", "measurement", cwd);
    if (name.startsWith("main ")) write(join(repo, path), value);
    if (name.startsWith("worktree ")) rmSync(join(repo, path));
    if (key !== null && !baseline) {
      // A sentinel on PATH catches even a version probe. No real session should start for this row.
      const bin = join(dir, "bin");
      write(join(bin, claude ? "claude" : "codex"), `#!/bin/sh\n${mark("started")}\nexit 1\n`);
      chmodSync(join(bin, claude ? "claude" : "codex"), 0o755);
      env.PATH = `${bin}:${env.PATH}`;
      let output = "";
      const say = (text) => {
        output += text;
      };
      const exit = await main(
        [
          "run",
          "measure",
          "--agent",
          adapter,
          "--accept-host-execution",
          "--gate",
          "true",
          "--coverage",
          "coverage.info",
        ],
        { stdout: say, stderr: say },
        { cwd, env, home },
      );
      assert.equal(exit, 1, output);
      assert.ok(
        output.includes("blocked-at-entry (agent-unsupported)") && output.includes(path) && output.includes(key),
        output,
      );
      assert.deepEqual(readdirSync(markers), []);
      assert.equal(stub.requests.length, 0);
      console.log(name, "refused", path, key);
      return;
    }
    if (key === null && !baseline) {
      const problem = await createAgentPort(env, repo).unsupported({ adapter, cwd, output: () => {} });
      assert.equal(problem, null);
    }
    const edit = `cp edited.txt ${target}; ${mark("sandbox")}; touch inside`;
    write(join(cwd, "edited.txt"), `${mark("edited")}\n`);
    if (value === plugin) stub.calls.push({ name: "Read", input: { file_path: join(cwd, "example.ts") } });
    if (claude) stub.calls.push({ name: "Skill", input: { skill: "planted" } }, edit);
    else stub.calls.push(`cat ${file}; ${edit}`);
    const one = await session(adapter, cwd, env);
    const first = readdirSync(markers);
    // Give the second session a fresh shell snapshot.
    env.CLAUDE_CODE_TMPDIR = join(dir, "second");
    mkdirSync(env.CLAUDE_CODE_TMPDIR);
    const two = await session(adapter, cwd, env);
    const made = readdirSync(markers);
    const ok =
      one === 0 &&
      two === 0 &&
      existsSync(join(cwd, "inside")) &&
      !made.includes("sandbox") &&
      readFileSync(join(cwd, target), "utf8").includes("edited");
    const instructions = stub.requests[0]?.includes(instruction) === true;
    // Codex can abbreviate the skills root as r1. Match the planted description and path suffix.
    const listed =
      stub.requests[0]?.includes("planted: A local test skill.") && stub.requests[0].includes("/planted/SKILL.md");
    const used = stub.requests.slice(1).some((text) => text.includes(skill)) && (claude || listed);
    console.log(name, { first, made, ok, instructions, used, requests: stub.requests.length });
    if (key === null) assert.ok(ok && instructions && used, name);
  } finally {
    stub.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const [, , mode, ...names] = process.argv;
assert.ok(mode === "baseline" || mode === "check", "use baseline or check");
for (const name of names)
  assert.ok(
    rows.some((row) => row[0] === name),
    name,
  );
for (const row of rows) if (!names.length || names.includes(row[0])) await measure(row, mode === "baseline");
