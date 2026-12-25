// What an agent turn leaves running (CORE-1533), and what the look for it costs a step. Needs `pnpm build`.
//
//   node measurements/left-running.mjs claude-code
//   node measurements/left-running.mjs codex
//   node measurements/left-running.mjs cost [times]
//
// The first two start the real CLI as the driver does, through the agent port, with no credentials and no network: a
// server on 127.0.0.1 plays the model, has the agent run one command and ends the turn. The home directory and the
// configuration are new ones in a temporary directory.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentPort } from "../dist/agents/index.js";
import { processStart } from "../dist/command-ports.js";
import { runProcess, runStep } from "../dist/process.js";

/** Goes on once the measurement has read the start of the process whose id is in ./left. */
const SEEN = "until [ -e seen ]; do sleep 0.1; done";

/** What the turn's one command is: null for a turn that only answers. */
const TURNS = {
  "answers alone": null,
  "writes a file": "echo hi > f",
  "leaves a job in the background of its shell": `nohup sleep 300 > /dev/null 2>&1 & echo $! > left; ${SEEN}; echo started`,
  "leaves a process in a session of its own":
    'node -e \'const left = require("child_process").spawn("sleep", ["300"], { detached: true, stdio: "ignore" }); ' +
    `require("fs").writeFileSync("left", left.pid + "\\n"); left.unref()'; ${SEEN}`,
};

const [what, given = "20"] = process.argv.slice(2);
if (what === "cost") await cost(Number(given));
else if (what === "claude-code" || what === "codex") {
  for (const [turn, command] of Object.entries(TURNS)) await play(what, turn, command);
} else {
  console.error("usage: node measurements/left-running.mjs claude-code|codex|cost [times]");
  process.exitCode = 2;
}

/** The middle time of a step that does nothing, with the look and without. */
async function cost(times) {
  const spec = { argv: ["true"], cwd: "/", env: process.env, stdin: "ignore", output: () => {}, onStart: () => {} };
  const starts = {
    without: () => runProcess({ ...spec, ownGroup: true }),
    with: () => runStep({ ...spec, who: "it", say: () => {} }),
  };
  const took = { without: [], with: [] };
  // The first step also starts the process that shows the driver's mark.
  const first = performance.now();
  await starts.with();
  console.log(`first step: ${Math.round(performance.now() - first)} ms`);
  for (let n = 0; n < times; n += 1) {
    for (const [name, start] of Object.entries(starts)) {
      const from = performance.now();
      await start();
      took[name].push(performance.now() - from);
    }
  }
  for (const [name, all] of Object.entries(took)) {
    all.sort((one, other) => one - other);
    const [low, middle, high] = [0, all.length >> 1, all.length - 1].map((at) => all[at].toFixed(0));
    console.log(`${name} the look: ${middle} ms (${low}-${high})`);
  }
}

/** One turn of `agent` whose command is `command`, and what the driver says of it. */
async function play(agent, turn, command) {
  const home = mkdtempSync(join(tmpdir(), "pharn-loop-left-running-"));
  const cwd = join(home, "work");
  mkdirSync(cwd);
  spawnSync("git", ["init", "--quiet", cwd]);
  const model = await standIn(command);
  // Whatever else asks for the network is refused at once: nothing listens on that port.
  const nowhere = "http://127.0.0.1:9";
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    USER: process.env.USER,
    SHELL: "/bin/sh",
    TMPDIR: tmpdir(),
    HTTPS_PROXY: nowhere,
    HTTP_PROXY: nowhere,
    NO_PROXY: "127.0.0.1",
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    ANTHROPIC_BASE_URL: model.url,
    ANTHROPIC_API_KEY: "stand-in",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CODEX_HOME: join(home, ".codex"),
  };
  mkdirSync(env.CODEX_HOME);
  const provider = ['name = "stand-in"', `base_url = "${model.url}/v1"`, 'wire_api = "responses"'];
  const config = ['model = "gpt-5"', 'model_provider = "standin"', "[model_providers.standin]", ...provider];
  writeFileSync(join(env.CODEX_HOME, "config.toml"), `${config.join("\n")}\n`);
  const [promptPath, transcriptPath] = ["prompt", "transcript"].map((name) => join(home, name));
  writeFileSync(promptPath, "Do it");
  let said = "";
  // The process that the turn's command starts, by its id and its start: that alone gets a signal here.
  let started = null;
  const watch = setInterval(() => {
    const [file, seen] = ["left", "seen"].map((name) => join(cwd, name));
    const [, pid] = (existsSync(file) ? readFileSync(file, "utf8") : "").match(/^(\d+)\n/) ?? [];
    if (started !== null || pid === undefined) return;
    started = { pid: Number(pid), start: processStart(Number(pid)) };
    writeFileSync(seen, "");
  }, 50);
  const result = await createAgentPort(env).run({
    ...{ adapter: agent, model: null, command: "", cwd, promptPath, transcriptPath, timeoutMs: 120_000 },
    onStart: () => {},
    output: (chunk) => {
      if (chunk.startsWith("pharn-loop: ")) said += chunk;
    },
  });
  clearInterval(watch);
  model.close();
  const counts = result.left === undefined ? "its result counts" : "the run stops on what it left";
  const ended = "exitCode" in result ? `exited ${result.exitCode}, and ${counts}` : "its result does not count";
  console.log(`${agent}, a turn that ${turn} (${model.asked()} requests): ${ended}\n${said || "nothing left\n"}`);
  if (started !== null && started.start !== null && processStart(started.pid) === started.start) {
    process.kill(started.pid);
  }
  rmSync(home, { recursive: true, force: true });
}

/** A model on 127.0.0.1 that asks for `command` once, when it is not null, and then ends the turn. */
async function standIn(command) {
  let asked = 0;
  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const claude = /^\/v1\/messages(\?|$)/.test(request.url);
    if (!claude && !request.url.startsWith("/v1/responses")) return response.writeHead(404).end("{}");
    const body = JSON.parse(text);
    const tools = (body.tools ?? []).map((tool) => tool.name);
    const last = JSON.stringify(claude ? body.messages.at(-1) : body.input);
    const ran = last.includes(claude ? "tool_result" : "function_call_output");
    const runs = !ran && (tools.includes("Bash") || tools.includes("exec_command")) ? command : null;
    asked += 1;
    const events = claude ? claudeEvents(body.model, runs) : codexEvents(runs);
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, asked: () => asked, close: () => server.close() };
}

function claudeEvents(model, command) {
  const usage = { input_tokens: 1, output_tokens: 1 };
  const message = { id: "msg_1", type: "message", role: "assistant", model, content: [], stop_reason: null, usage };
  const [content_block, delta, stop_reason] =
    command === null
      ? [{ type: "text", text: "" }, { type: "text_delta", text: "done" }, "end_turn"]
      : [
          { type: "tool_use", id: "toolu_1", name: "Bash", input: {} },
          { type: "input_json_delta", partial_json: JSON.stringify({ command }) },
          "tool_use",
        ];
  return [
    { type: "message_start", message },
    { type: "content_block_start", index: 0, content_block },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
}

function codexEvents(command) {
  const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "exec_command" };
  const item =
    command === null
      ? { type: "message", role: "assistant", id: "msg_1", content: [{ type: "output_text", text: "done" }] }
      : { ...call, arguments: JSON.stringify({ cmd: command }) };
  const input = { input_tokens: 1, input_tokens_details: null };
  const usage = { ...input, output_tokens: 1, output_tokens_details: null, total_tokens: 2 };
  return [
    { type: "response.created", response: { id: "r1" } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "r1", usage } },
  ];
}
