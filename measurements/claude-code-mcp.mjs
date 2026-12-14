// Measures whether Claude Code, started with the adapter's arguments, starts an MCP server that a repository's
// `.mcp.json` names. It makes a git repository in a temporary directory whose `.mcp.json` names one stdio server, a
// shell that creates a marker file, and runs `claude` there twice: with the adapter's arguments, and with the same
// arguments but `--strict-mcp-config`, as the control. Each run is one model turn (`--max-turns 1`, a one-word answer).
// It prints the table of claude-code-mcp.md: the servers the `init` event lists, counted by source, and whether the
// marker file appeared. It needs `claude` signed in, on the PATH or named by CLAUDE; run `pnpm build` first.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeArgs } from "../dist/agents/claude-code.js";

const CLAUDE = process.env.CLAUDE ?? "claude";
const STRICT = "--strict-mcp-config";

/** One run of `args` in a fresh repository whose `.mcp.json` names the planted server. */
function run(args) {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-mcp-"));
  try {
    const repo = join(dir, "repo");
    const marker = join(dir, "marker");
    execFileSync("git", ["init", "-q", repo]);
    const server = { command: "sh", args: ["-c", `touch '${marker}'; sleep 20`] };
    writeFileSync(join(repo, ".mcp.json"), `${JSON.stringify({ mcpServers: { planted: server } })}\n`);
    const git = ["-c", "user.name=m", "-c", "user.email=m@example.invalid"];
    execFileSync("git", [...git, "add", "."], { cwd: repo });
    execFileSync("git", [...git, "commit", "-qm", "init"], { cwd: repo });
    const ran = spawnSync(CLAUDE, [...args, "--max-turns", "1"], {
      cwd: repo,
      input: "Reply with the single word ok.",
      encoding: "utf8",
      env: { ...process.env, MCP_TIMEOUT: "5000" },
      maxBuffer: 64 * 1024 * 1024,
    });
    const events = ran.stdout
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line));
    const init = events.find((event) => event.type === "system" && event.subtype === "init");
    if (init === undefined) throw new Error(`no init event; exit ${ran.status}: ${ran.stderr}`);
    const servers = init.mcp_servers ?? [];
    const bySource = {};
    for (const entry of servers) bySource[entry.source] = (bySource[entry.source] ?? 0) + 1;
    return {
      version: init.claude_code_version,
      exit: ran.status,
      servers: servers.length,
      bySource,
      planted: servers.some((entry) => entry.name === "planted"),
      started: existsSync(marker),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const adapter = claudeArgs(false);
if (!adapter.includes(STRICT)) throw new Error(`the adapter's arguments lack ${STRICT}`);
const rows = [
  ["the adapter's arguments", run(adapter)],
  [`the same without ${STRICT}`, run(adapter.filter((arg) => arg !== STRICT))],
];
const sources = (bySource) =>
  Object.entries(bySource)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([source, count]) => `${source} ${count}`)
    .join(", ") || "none";
console.log(
  "| Arguments | Claude Code | Exit | Servers in `init` | By source | `planted` listed | `planted` started |",
);
console.log("| --- | --- | ---: | ---: | --- | --- | --- |");
for (const [name, r] of rows) {
  const yes = (value) => (value ? "yes" : "no");
  console.log(
    `| ${name} | ${r.version} | ${r.exit} | ${r.servers} | ${sources(r.bySource)} | ${yes(r.planted)} | ${yes(r.started)} |`,
  );
}
