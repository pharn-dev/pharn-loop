// Packs the package as npm would publish it and runs the tarball from an empty directory, the way a user's
// `npx pharn-loop` would. Fails unless `--version` prints the version in package.json and `--help` exits 0.
// `--offline` keeps npx on the tarball: 0.0.0 is also the version of the placeholder that reserves the name on npm, so a
// registry fallback could otherwise pass. The check against the published package is PL1.11.
// Run from the repo root after `pnpm build`: node scripts/check-pack.mjs
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));
if (!existsSync("dist/bin.js")) {
  console.error("check-pack: dist/bin.js is missing: run `pnpm build` first");
  process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), "pharn-loop-pack-"));
const packDir = join(work, "pack");
const emptyDir = join(work, "empty");
const cacheDir = join(work, "npm-cache");

function run(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, npm_config_cache: cacheDir, npm_config_update_notifier: "false" },
  });
  if (result.error) throw result.error;
  return result;
}

let failed = false;
try {
  mkdirSync(packDir);
  mkdirSync(emptyDir);
  const pack = run("npm", ["pack", "--json", "--pack-destination", packDir], process.cwd());
  if (pack.status !== 0) throw new Error(`npm pack failed:\n${pack.stderr}`);
  const [{ filename, files }] = JSON.parse(pack.stdout);
  const tarball = join(packDir, filename);
  console.log(`packed ${filename}: ${files.map((file) => file.path).join(", ")}`);

  const npx = (arg) => run("npx", ["--yes", "--offline", "--package", tarball, "pharn-loop", arg], emptyDir);

  const versionRun = npx("--version");
  if (versionRun.status !== 0 || versionRun.stdout !== `${version}\n`) {
    throw new Error(
      `npx <tarball> --version: exit ${versionRun.status}, stdout ${JSON.stringify(versionRun.stdout)}, expected ${JSON.stringify(`${version}\n`)}\n${versionRun.stderr}`,
    );
  }
  const helpRun = npx("--help");
  if (helpRun.status !== 0 || !helpRun.stdout.includes("Usage:")) {
    throw new Error(`npx <tarball> --help: exit ${helpRun.status}\n${helpRun.stdout}${helpRun.stderr}`);
  }
  console.log(`npx <tarball> --version printed ${version} from an empty directory`);
} catch (error) {
  failed = true;
  console.error(`check-pack: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
