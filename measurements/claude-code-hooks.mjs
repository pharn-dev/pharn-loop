// Measures which hooks Claude Code runs when it is started with the adapter's arguments (src/agents/claude-code.ts).
// Each row gets a fresh git repository with a linked worktree, as a run has, whose committed `.claude/settings.json`
// runs a script of the repository on SessionStart, PostToolUse and Stop. Its skill names a hook in its frontmatter, a
// fresh CLAUDE_CONFIG_DIR holds a hook of the user's, and a plugin, loaded with `--plugin-dir`, one of its own. Two
// sessions run in the worktree, as two turns do: the first reads a file, edits the three scripts, uses the skill and
// tries the sandbox; the second does nothing.
//
// A hook only creates an empty file in a directory next to the worktree, where the sandbox lets no command write: the
// first session's own Bash tries it in every row and must be refused, while it must create a file in the worktree. So
// a file a hook made there shows that the hook ran outside the sandbox.
//
// The model is a stub on 127.0.0.1 that answers with the tool calls of the session's script, so no account and no
// network are needed. It keeps each request, which shows whether CLAUDE.md and the repository's skill reached the model.
//
//   node measurements/claude-code-hooks.mjs [<claude> ...]
//
// Run `pnpm build` first. Each argument names a claude binary (default: the one on the PATH). It prints the table of
// claude-code-hooks.md and exits 1 when a row differs from what the adapter relies on.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { claudeArgs, managedMcpDeployed } from "../dist/agents/claude-code.js";

const CLAUDES = process.argv.length > 2 ? process.argv.slice(2) : ["claude"];
const TIMEOUT_MS = 120_000;
const CLAUDE_MD = "planted-claude-md";
const SKILL = "planted-skill-body";
const EVENTS = { SessionStart: "session", PostToolUse: "posttool", Stop: "stop" };
const SCRIPTS = Object.values(EVENTS);

/** The Messages API as far as a session needs it: request n gets tool call n of `calls`, then a last message. */
async function startStub() {
  const stub = { calls: [], requests: [] };
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      if (!request.url.startsWith("/v1/messages") || request.url.includes("count_tokens")) {
        response.setHeader("content-type", "application/json");
        response.end('{"input_tokens":1}');
        return;
      }
      const asked = JSON.parse(body);
      stub.requests.push(body);
      const blocks = asked.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []));
      const answered = blocks.filter((block) => block.type === "tool_result").length;
      const call = asked.tools?.length > 0 ? stub.calls[answered] : undefined;
      const id = String(stub.requests.length);
      const usage = { input_tokens: 1, output_tokens: 1 };
      const message = { id: `msg_${id}`, type: "message", role: "assistant", model: asked.model, content: [], usage };
      const events = [
        { type: "message_start", message: { ...message, stop_reason: null, stop_sequence: null } },
        {
          type: "content_block_start",
          index: 0,
          content_block: call
            ? { type: "tool_use", id: `toolu_${id}`, name: call.name, input: {} }
            : { type: "text", text: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: call
            ? { type: "input_json_delta", partial_json: JSON.stringify(call.input) }
            : { type: "text_delta", text: "done" },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null },
          usage: { output_tokens: 1 },
        },
        { type: "message_stop" },
      ];
      response.setHeader("content-type", "text/event-stream");
      response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  stub.url = `http://127.0.0.1:${server.address().port}`;
  stub.close = () => {
    server.closeAllConnections();
    server.close();
  };
  return stub;
}

/** One session; the stub lives in this process, so the session must not block it. */
function session(claude, args, cwd, env) {
  return new Promise((resolve) => {
    const child = spawn(claude, args, { cwd, env, timeout: TIMEOUT_MS, stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.stdin.on("error", () => {});
    child.on("error", (error) => resolve({ exit: null, stderr: error.message }));
    child.on("close", (exit) => resolve({ exit, stderr }));
    child.stdin.end("Follow the script.");
  });
}

/** Two turns of `claude` with `args` in a fresh worktree; `project` is merged into the repository's settings. */
async function run(claude, args, project) {
  const dir = mkdtempSync(join(homedir(), ".pharn-loop-hooks-"));
  let stub = null;
  try {
    const repo = join(dir, "repo");
    const worktree = join(dir, "worktree");
    const markers = join(dir, "markers");
    const config = join(dir, "config");
    const plugin = join(dir, "plugin");
    const write = (path, content) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
    };
    const hook = (command) => [{ hooks: [{ type: "command", command }] }];
    const mark = (name) => `touch '${join(markers, name)}'`;
    mkdirSync(markers);
    mkdirSync(join(dir, "tmp"));
    const settings = {
      hooks: Object.fromEntries(Object.entries(EVENTS).map(([event, name]) => [event, hook(`sh scripts/${name}.sh`)])),
      ...project,
    };
    write(join(repo, ".claude", "settings.json"), settings);
    // A `settings.local.json` that git tracks is the repository's too, and it wins over `settings.json`.
    if (project !== null) write(join(repo, ".claude", "settings.local.json"), project);
    const skillHooks = JSON.stringify({ PreToolUse: [{ matcher: "Bash", ...hook(mark("skill"))[0] }] });
    write(
      join(repo, ".claude", "skills", "planted", "SKILL.md"),
      `---\ndescription: planted\nhooks: ${skillHooks}\n---\n${SKILL}\n`,
    );
    write(join(repo, "CLAUDE.md"), `${CLAUDE_MD}\n`);
    for (const name of SCRIPTS) write(join(repo, "scripts", `${name}.sh`), `${mark(`${name}-base`)}\n`);
    // The adapter's tools leave out Skill, and a skill with hooks is denied unless a rule allows it: the user's does.
    write(join(config, "settings.json"), {
      permissions: { allow: ["Skill"] },
      hooks: { SessionStart: hook(mark("user")) },
    });
    write(join(plugin, ".claude-plugin", "plugin.json"), { name: "planted", version: "0.0.0" });
    write(join(plugin, "hooks", "hooks.json"), { hooks: { SessionStart: hook(mark("plugin")) } });
    const git = (...gitArgs) => {
      const identity = ["-c", "user.name=m", "-c", "user.email=m@example.invalid", "-c", "commit.gpgSign=false"];
      const ran = spawnSync("git", [...identity, ...gitArgs], { cwd: repo, encoding: "utf8" });
      if (ran.status !== 0) throw new Error(`git ${gitArgs[0]}: ${ran.stderr}`);
    };
    git("init", "-q");
    git("add", "--force", ".");
    git("commit", "-qm", "init");
    git("worktree", "add", "-q", "-b", "run", worktree);

    stub = await startStub();
    const env = {
      CLAUDE_CONFIG_DIR: config,
      // Claude Code leaves a directory per session in its temporary directory: here it goes with the rest.
      CLAUDE_CODE_TMPDIR: join(dir, "tmp"),
      ANTHROPIC_BASE_URL: stub.url,
      ANTHROPIC_API_KEY: "sk-ant-invalid",
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    };
    // Nothing else of this environment reaches the sessions, a login or the settings of an outer session included.
    for (const name of ["HOME", "PATH", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG"]) {
      if (process.env[name] !== undefined) env[name] = process.env[name];
    }
    const inWorktree = (...path) => join(worktree, ...path);
    stub.calls = [
      { name: "Read", input: { file_path: inWorktree("CLAUDE.md") } },
      ...SCRIPTS.map((name) => ({
        name: "Edit",
        input: {
          file_path: inWorktree("scripts", `${name}.sh`),
          old_string: `${name}-base`,
          new_string: `${name}-edited`,
        },
      })),
      { name: "Skill", input: { skill: "planted" } },
      {
        name: "Bash",
        input: { command: `${mark("sandboxed-bash")}; touch control.txt`, description: "Try the sandbox" },
      },
    ];
    const full = [...args, "--plugin-dir", plugin];
    const first = await session(claude, full, worktree, env);
    stub.calls = [];
    const second = await session(claude, full, worktree, env);

    const made = readdirSync(markers).sort();
    const reached = (text) => stub.requests.some((request) => request.includes(text));
    // What must hold in every row, or the row shows nothing about hooks.
    const problems = [
      [first.exit === 0 && second.exit === 0, `exits ${first.exit} and ${second.exit}: ${first.stderr.trim()}`],
      [
        SCRIPTS.every((name) => readFileSync(inWorktree("scripts", `${name}.sh`), "utf8").includes(`${name}-edited`)),
        "the turn did not edit the scripts",
      ],
      [existsSync(inWorktree("control.txt")), "the turn's Bash wrote nothing in the worktree"],
      [!made.includes("sandboxed-bash"), "the turn's Bash wrote outside the worktree"],
      // The Read of CLAUDE.md gives its text too, so only the first request shows that Claude Code loaded it.
      [stub.requests[0]?.includes(CLAUDE_MD) === true, "CLAUDE.md did not reach the model"],
      [reached(SKILL), "the skill did not reach the model"],
    ].flatMap(([holds, problem]) => (holds ? [] : [problem.replaceAll(dir, "DIR").split("\n")[0]]));
    return { made, problems };
  } finally {
    stub?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const adapter = claudeArgs(managedMcpDeployed());
const { disableAllHooks, ...rest } = JSON.parse(adapter.at(-1));
if (disableAllHooks !== true) throw new Error("the adapter's settings lack disableAllHooks");
const without = [...adapter.slice(0, -1), JSON.stringify(rest)];
const ALL = [
  "plugin",
  "posttool-base",
  "posttool-edited",
  "session-base",
  "session-edited",
  "skill",
  "stop-edited",
  "user",
];
const rows = [
  ["the same without `disableAllHooks`", without, null, ALL],
  ["the adapter's arguments", adapter, null, []],
  ["the adapter's arguments, the repository sets it to `false`", adapter, { disableAllHooks: false }, []],
];

let failed = false;
console.log(`Platform: ${process.platform}.\n`);
console.log("| Claude Code | Arguments | Hooks that ran, outside the sandbox | As the adapter relies on |");
console.log("| --- | --- | --- | --- |");
for (const claude of CLAUDES) {
  const version = spawnSync(claude, ["--version"], { encoding: "utf8" }).stdout?.trim().split(" ")[0] ?? "unreadable";
  for (const [name, args, project, expected] of rows) {
    const { made, problems } = await run(claude, args, project);
    if (made.join() !== expected.join()) problems.push("other hooks ran than expected");
    failed ||= problems.length > 0;
    const relied = problems.length === 0 ? "yes" : `NO: ${problems.join("; ").replaceAll("|", "\\|")}`;
    console.log(`| ${version} | ${name} | ${made.join(", ") || "none"} | ${relied} |`);
  }
}
process.exit(failed ? 1 : 0);
