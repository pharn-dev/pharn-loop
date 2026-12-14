// Measures which MCP servers Claude Code starts when it is started with the adapter's arguments
// (src/agents/claude-code.ts). Each run gets a fresh git repository whose `.mcp.json` names a server, a fresh
// CLAUDE_CONFIG_DIR whose `.claude.json` names one for the user, and a plugin, loaded with `--plugin-dir`, that names
// one. Each server is a shell that creates a marker file. A run reads the servers the `init` event lists and the markers
// that appeared. No model call is needed: the servers start before the first one, and the runs use an invalid API key,
// so each ends "Invalid API key" with exit 1 after its `init` event, and needs no account.
//
//   node measurements/claude-code-mcp.mjs            no managed MCP file on this machine
//   node measurements/claude-code-mcp.mjs --managed  a managed-mcp.json is deployed, naming a server that creates the
//                                                    file MANAGED_MARKER (an administrator writes it; see
//                                                    .github/workflows/claude-code-mcp.yml)
//
// Run `pnpm build` first. CLAUDE names the claude binary (default: the one on the PATH). It prints the table of
// claude-code-mcp.md and exits 1 when a run differs from what the adapter relies on.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeArgs, managedMcpDeployed } from "../dist/agents/claude-code.js";

const CLAUDE = process.env.CLAUDE ?? "claude";
const STRICT = "--strict-mcp-config";
const MANAGED = process.argv.includes("--managed");
const MANAGED_MARKER = process.env.MANAGED_MARKER;
const PLANTED = ["project", "user", "plugin"];

/** A stdio server that creates `marker` when Claude Code starts it. */
const server = (marker) => ({ command: "sh", args: ["-c", `touch '${marker}'; sleep 20`] });

/** One run of Claude Code with `args`, with a server planted in each place; what `init` listed and what started. */
function run(args) {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-mcp-"));
  try {
    const marker = (name) => join(dir, `marker-${name}`);
    const repo = join(dir, "repo");
    const config = join(dir, "config");
    const plugin = join(dir, "plugin");
    mkdirSync(repo);
    mkdirSync(config);
    mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
    const json = (value) => `${JSON.stringify(value)}\n`;
    writeFileSync(join(repo, ".mcp.json"), json({ mcpServers: { "project-planted": server(marker("project")) } }));
    writeFileSync(join(config, ".claude.json"), json({ mcpServers: { "user-planted": server(marker("user")) } }));
    const manifest = { name: "planted", version: "0.0.0", mcpServers: { "plugin-planted": server(marker("plugin")) } };
    writeFileSync(join(plugin, ".claude-plugin", "plugin.json"), json(manifest));
    const git = (...gitArgs) =>
      spawnSync("git", ["-c", "user.name=m", "-c", "user.email=m@example.invalid", ...gitArgs], { cwd: repo });
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "init");
    if (MANAGED_MARKER !== undefined) rmSync(MANAGED_MARKER, { force: true });

    const env = { ...process.env, CLAUDE_CONFIG_DIR: config, ANTHROPIC_API_KEY: "sk-ant-invalid", MCP_TIMEOUT: "5000" };
    for (const name of ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]) delete env[name];
    env.DISABLE_AUTOUPDATER = "1";
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
    const ran = spawnSync(CLAUDE, [...args, "--plugin-dir", plugin], {
      cwd: repo,
      input: "Reply with the single word ok.",
      encoding: "utf8",
      env,
      timeout: 120_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    const events = (ran.stdout ?? "")
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line));
    const init = events.find((event) => event.type === "system" && event.subtype === "init");
    const started = PLANTED.filter((name) => existsSync(marker(name)));
    if (MANAGED_MARKER !== undefined && existsSync(MANAGED_MARKER)) started.push("managed");
    return {
      version: init?.claude_code_version ?? null,
      exit: ran.status,
      listed: init === undefined ? null : (init.mcp_servers ?? []).map((entry) => entry.name),
      started,
      stderr: (ran.stderr ?? "").trim().split("\n").at(-1) ?? "",
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (managedMcpDeployed() !== MANAGED) {
  throw new Error(
    MANAGED ? "--managed, but no managed MCP file is deployed" : "a managed MCP file is deployed: pass --managed",
  );
}
if (MANAGED && MANAGED_MARKER === undefined) throw new Error("--managed needs MANAGED_MARKER");
const version = spawnSync(CLAUDE, ["--version"], { encoding: "utf8" }).stdout.trim();
const adapter = claudeArgs(managedMcpDeployed());
const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

// Each row: the arguments, and what the adapter relies on (`init: false` means Claude Code exits before its `init`).
const rows = MANAGED
  ? [
      ["the adapter's arguments (no strict flag)", adapter, { init: true, started: ["managed"] }],
      [`the same with ${STRICT}`, [...adapter, STRICT], { init: false, started: [] }],
    ]
  : [
      ["the adapter's arguments", adapter, { init: true, listed: 0, started: [] }],
      [`the same without ${STRICT}`, adapter.filter((arg) => arg !== STRICT), { init: true, started: PLANTED }],
    ];
if (!MANAGED && !adapter.includes(STRICT)) throw new Error(`the adapter's arguments lack ${STRICT}`);

let failed = false;
console.log(`Claude Code: ${version}. Managed MCP file: ${MANAGED ? "deployed" : "none"}.\n`);
console.log("| Arguments | Exit | `init` | Servers listed | Started | As the adapter relies on |");
console.log("| --- | ---: | --- | ---: | --- | --- |");
for (const [name, args, expected] of rows) {
  const r = run(args);
  const ok =
    (r.listed !== null) === expected.init &&
    (expected.listed === undefined || r.listed?.length === expected.listed) &&
    same(r.started, expected.started);
  failed ||= !ok;
  const listed = r.listed === null ? "-" : String(r.listed.length);
  const started = r.started.length === 0 ? "none" : r.started.join(", ");
  console.log(
    `| ${name} | ${r.exit} | ${r.listed === null ? "none" : "yes"} | ${listed} | ${started} | ${ok ? "yes" : "NO"} |`,
  );
  if (r.listed === null) console.log(`|  | | stderr: ${r.stderr.replaceAll("|", "\\|")} | | | |`);
}
process.exit(failed ? 1 : 0);
