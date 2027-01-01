// CORE-1353. Run after pnpm build, outside any sandbox that would itself block the control.
import { strict as assert } from "node:assert";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as tcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { NAMED_ADAPTERS } from "../dist/agents/index.js";
import { codexEvents } from "./model-events.mjs";

const run = promisify(execFile);
const key = "sandbox_workspace_write.network_access";
const probe = `import { connect } from "node:net";
const socket = connect(Number(process.argv[2]), "127.0.0.1");
socket.setTimeout(3000, () => socket.destroy(new Error("timeout")));
socket.on("connect", () => console.log("probe connected"));
socket.on("error", (error) => {
  if (error.syscall !== "connect") throw error;
  console.log("probe", error.code);
});
`;

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function measure(source) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pharn-network-")));
  const repo = join(dir, "repo");
  const cwd = join(dir, "work");
  const home = join(dir, "home");
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    CODEX_HOME: join(home, ".codex"),
    USER: process.env.USER,
    SHELL: "/bin/sh",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    HTTPS_PROXY: "http://127.0.0.1:9",
    HTTP_PROXY: "http://127.0.0.1:9",
    NO_PROXY: "127.0.0.1",
  };
  let hits = 0;
  const target = tcpServer((socket) => {
    hits++;
    socket.end();
  });
  let result;
  const model = createServer(async (req, res) => {
    if (req.url !== "/v1/responses") return res.end("{}");
    let body = "";
    for await (const chunk of req) body += chunk;
    const { input, tools } = JSON.parse(body);
    const output = input?.find((item) => item.type === "function_call_output" && item.call_id === "call_1");
    if (output) result = output.output;
    const ask = !output && tools?.some((tool) => tool.name === "exec_command");
    const events = codexEvents(ask ? `node probe.mjs ${target.address().port}` : null);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
  try {
    const port = await listen(target);
    const endpoint = await listen(model);
    mkdirSync(env.CODEX_HOME, { recursive: true });
    mkdirSync(join(repo, ".codex"), { recursive: true });
    writeFileSync(
      join(env.CODEX_HOME, "config.toml"),
      `model = "gpt-5"
model_provider = "standin"
${source === "user" ? `${key} = true` : ""}
[model_providers.standin]
name = "standin"
wire_api = "responses"
base_url = "http://127.0.0.1:${endpoint}/v1"
[projects.${JSON.stringify(repo)}]
trust_level = "trusted"
[projects.${JSON.stringify(cwd)}]
trust_level = "trusted"
`,
    );
    writeFileSync(join(repo, ".codex/config.toml"), source === "project" ? `${key} = true\n` : "");
    writeFileSync(join(repo, "probe.mjs"), probe);
    const git = (...args) =>
      execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], {
        cwd: repo,
        env,
      });
    git("init", "-q");
    git("add", "-f", ".");
    git("commit", "-qm", "fixture");
    git("worktree", "add", "-qb", "measurement", cwd);

    const [cli, ...args] = NAMED_ADAPTERS.codex.argv({ cwd, model: null, command: "", promptPath: "" });
    const index = args.indexOf(`${key}=false`);
    assert.equal(args[index - 1], "-c");
    assert.equal(args.filter((arg) => arg.startsWith(key)).length, 1);
    const before = args.toSpliced(index - 1, 2);
    for (const argv of [before, args]) {
      // Prove the same probe and listener work from the host, even for the default-off case.
      hits = 0;
      const host = await run(process.execPath, ["probe.mjs", String(port)], { cwd, env, timeout: 5000 });
      assert.equal(host.stdout.trim(), "probe connected");
      assert.equal(hits, 1);
      hits = 0;
      result = undefined;
      const session = run(cli, argv, { cwd, env, timeout: 45000 });
      session.child.stdin.on("error", () => {});
      session.child.stdin.end("Run the network probe.");
      const { stdout } = await session;
      const events = stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.ok(
        events.some((event) => event.type === "turn.completed"),
        "Codex did not complete the turn",
      );
      // A turn can complete even if its command failed after printing an expected outcome.
      const commands = events.filter(
        (event) => event.type === "item.completed" && event.item.type === "command_execution",
      );
      assert.equal(commands.length, 1, "expected exactly one completed probe command");
      const { exit_code, aggregated_output } = commands[0].item;
      assert.equal(exit_code, 0, aggregated_output);
      const outcome = aggregated_output.trim();
      assert.ok(result?.split("\n").includes(outcome), "the probe's output did not reach the model");
      console.log(source, argv === before ? "before" : "adapter", outcome, hits);
      if (argv === before && source !== "neither") {
        assert.equal(outcome, "probe connected");
        assert.equal(hits, 1);
      } else {
        assert.equal(hits, 0);
        assert.match(outcome, /^probe (EPERM|EACCES|ENETUNREACH)$/);
      }
    }
  } finally {
    model.closeAllConnections();
    model.close();
    target.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const source of ["project", "user", "neither"]) await measure(source);
