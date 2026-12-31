import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { parse } from "smol-toml";
import { repeatedKeys } from "../gate/discover.js";
import { asObject } from "./adapter.js";

// CORE-1351. A turn need only edit an ordinary script, not the settings that name it. Never try to
// decide where a shell command leads, which provider is active or which projects a user trusts.
const CLAUDE_KEYS = [
  "apiKeyHelper",
  "awsAuthRefresh",
  "awsCredentialExport",
  "gcpAuthRefresh",
  "otelHeadersHelper",
  "proxyAuthHelper",
  "env",
  // A project plugin can declare a language server. Its manifest can live outside the worktree.
  "enabledPlugins",
  "extraKnownMarketplaces",
  "additionalMarketplaces",
];
const CODEX_KEYS = ["hooks", "mcp_servers", "plugins", "marketplaces"];
const MAX_BYTES = 1024 * 1024;

function settingsText(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error("not a small file");
    const bytes = Buffer.alloc(stat.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const count = readSync(fd, bytes, used, bytes.length - used, null);
      if (count === 0) break;
      used += count;
    }
    if (used !== stat.size) throw new Error("size changed");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used));
  } finally {
    closeSync(fd);
  }
}

/** Only fixed file and key names reach a refusal. A parser error can include the command or a secret. */
function problem(root: string, dir: string, files: readonly string[]): string | null {
  let name = dir;
  try {
    const directory = lstatSync(join(root, dir), { throwIfNoEntry: false });
    if (!directory) return null;
    if (!directory.isDirectory()) return `"${dir}" must be a directory, not a link or other file`;
    for (const file of files) {
      name = `${dir}/${file}`;
      const path = join(root, name);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) continue;
      if (!stat.isFile()) return `"${name}" must be a regular file, not a link or special file`;
      const risk = "can run an edited script outside the sandbox";
      if (file === "hooks.json") return `"${name}" ${risk}: remove the project hooks before running`;
      if (stat.size > MAX_BYTES) return `"${name}" exceeds the 1 MiB settings limit: reduce it before running`;
      const text = settingsText(path);
      const toml = file === "config.toml";
      const table = toml ? parse(text) : asObject(JSON.parse(text));
      if (!table || (!toml && repeatedKeys(text).length !== 0)) {
        return `"${name}" must be a JSON object with no repeated keys`;
      }
      const key = (toml ? CODEX_KEYS : CLAUDE_KEYS).find((key) => Object.hasOwn(table, key));
      if (key) return `"${name}" sets "${key}", which ${risk}: remove that project setting before running`;
    }
    return null;
  } catch {
    return `cannot safely read "${name}": check its permissions and syntax before running`;
  }
}

export function projectSettingsProblem(adapter: string, root: string): string | null {
  if (adapter === "claude-code") return problem(root, ".claude", ["settings.json", "settings.local.json"]);
  if (adapter === "codex") return problem(root, ".codex", ["hooks.json", "config.toml"]);
  return null;
}
