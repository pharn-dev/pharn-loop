import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { projectSettingsProblem } from "../../src/agents/project-settings.js";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "pharn-settings-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".claude"));
  mkdirSync(join(root, ".codex"));
  return root;
}

test.each([
  "apiKeyHelper",
  "awsCredentialExport",
  "awsAuthRefresh",
  "gcpAuthRefresh",
  "otelHeadersHelper",
  "proxyAuthHelper",
  "env",
  "enabledPlugins",
  "extraKnownMarketplaces",
  "additionalMarketplaces",
])("refuses Claude Code %s in either file without showing its value", (key) => {
  const root = fixture();
  for (const path of [".claude/settings.json", ".claude/settings.local.json"]) {
    writeFileSync(join(root, path), JSON.stringify({ [key]: "private" }));
    const problem = projectSettingsProblem("claude-code", root);
    expect(problem).toContain(key);
    expect(problem).toContain(path);
    expect(problem).not.toContain("private");
    expect(projectSettingsProblem("codex", root)).toBeNull();
    expect(projectSettingsProblem("command", root)).toBeNull();
    rmSync(join(root, path));
  }
});

test.each(["plugins", "marketplaces"])("refuses Codex %s without showing the entry", (key) => {
  const root = fixture();
  writeFileSync(join(root, ".codex/config.toml"), `[${key}."private"]`);
  const problem = projectSettingsProblem("codex", root);
  expect(problem).toContain(".codex/config.toml");
  expect(problem).toContain(key);
  expect(problem).not.toContain("private");
});

test.each([
  '[mcp_servers."one"]\ncommand = "private"',
  '"mcp_servers".one.command = "private"',
  'mcp_servers = {one = {command = "private"}}',
  '["mcp_\\u0073ervers".one]',
  "[[hooks.SessionStart]]",
  "hooks = {}",
  "[hooks]\n[hooks]",
  'bad = "private',
])("Codex reads TOML structurally or refuses an ambiguous file (%s)", (text) => {
  const root = fixture();
  writeFileSync(join(root, ".codex/config.toml"), text);
  const problem = projectSettingsProblem("codex", root);
  expect(problem).toContain(".codex/config.toml");
  expect(problem).not.toContain("private");
  expect(projectSettingsProblem("claude-code", root)).toBeNull();
});

test.each([
  '{"\\u0065nv":{}}',
  '{"k":true,"k":false}',
  "[]",
  '{"private":',
  Buffer.from([255]),
  `${" ".repeat(1024 * 1024)}{}`,
])("invalid, ambiguous, escaped or oversized settings (%#)", (text) => {
  const root = fixture();
  writeFileSync(join(root, ".claude/settings.json"), text);
  const problem = projectSettingsProblem("claude-code", root);
  expect(problem).toContain(".claude/settings.json");
  expect(problem).not.toContain("private");
});

test("benign settings, comments and strings leave the adapters available", () => {
  const root = fixture();
  writeFileSync(
    join(root, ".claude/settings.json"),
    '{"hooks":{},"permissions":{"allow":["Read"]},"description":"env"}',
  );
  writeFileSync(join(root, ".codex/config.toml"), '# [hooks]\nmodel="mcp_servers"\n[features]\nhooks=true');
  for (const adapter of ["claude-code", "codex"]) expect(projectSettingsProblem(adapter, root)).toBeNull();
});

test("refuses a link at either level, a directory and a FIFO without opening it", () => {
  const root = fixture();
  const file = join(root, ".codex/config.toml");
  const dir = join(root, ".claude");
  rmSync(dir, { recursive: true });
  symlinkSync(join(root, "absent"), dir);
  expect(projectSettingsProblem("claude-code", root)).toContain(".claude");
  symlinkSync(join(root, "absent"), file);
  expect(projectSettingsProblem("codex", root)).toContain("config.toml");
  rmSync(file);
  mkdirSync(file);
  expect(projectSettingsProblem("codex", root)).toContain("config.toml");
  rmSync(file, { recursive: true });
  execFileSync("mkfifo", [file]);
  expect(projectSettingsProblem("codex", root)).toContain("config.toml");
});

test("settings follow the volume's letter case", () => {
  const root = fixture();
  writeFileSync(join(root, ".codex", "CONFIG.toml"), "[hooks]");
  expect(projectSettingsProblem("codex", root) !== null).toBe(existsSync(join(root, ".codex/config.toml")));
});
