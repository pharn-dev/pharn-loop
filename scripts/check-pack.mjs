// Packs the package as npm would publish it and runs the tarball from an empty directory, the way a user's
// `npx pharn-loop` would. Fails unless the tarball holds the configuration schema and the reply schema, `--version`
// prints the version in package.json and `--help` exits 0.
// `--offline` keeps npx on the tarball: the version being packed may also be on npm (the placeholder that reserves the
// name is 0.0.0), so a registry fallback could otherwise pass. The runtime dependencies, each pinned to an exact version,
// are put in the empty npm cache first, so the offline install finds them. scripts/check-release.mjs checks a version
// once it is published.
// It removes dist/ and builds it again first, so the tarball holds the current source and no file left by an old build.
// `--out <dir>` keeps the tarball in <dir> once every check has passed: release.yml publishes the tarball this script ran.
// Run from the repo root: node scripts/check-pack.mjs [--out <dir>]
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
if (!(args.length === 0 || (args.length === 2 && args[0] === "--out" && args[1] !== ""))) {
  console.error("usage: node scripts/check-pack.mjs [--out <dir>]");
  process.exit(2);
}
const outDir = args.length === 2 ? resolve(args[1]) : null;

const { version, dependencies = {} } = JSON.parse(readFileSync("package.json", "utf8"));
rmSync("dist", { recursive: true, force: true });
const build = spawnSync("pnpm", ["run", "build"], { stdio: "inherit" });
if (build.error || build.status !== 0) {
  console.error(`check-pack: pnpm run build failed${build.error ? `: ${build.error.message}` : ""}`);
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
  for (const [name, pin] of Object.entries(dependencies)) {
    const add = run("npm", ["cache", "add", `${name}@${pin}`], process.cwd());
    if (add.status !== 0) throw new Error(`npm cache add ${name}@${pin} failed:\n${add.stderr}`);
  }
  const pack = run("npm", ["pack", "--json", "--pack-destination", packDir], process.cwd());
  if (pack.status !== 0) throw new Error(`npm pack failed:\n${pack.stderr}`);
  // A list, or an object with each package under its name.
  const [{ filename, files }] = Object.values(JSON.parse(pack.stdout));
  const tarball = join(packDir, filename);
  console.log(`packed ${filename}: ${files.map((file) => file.path).join(", ")}`);
  // A run that reads a configuration file validates it against the schema the package ships next to dist/.
  if (!files.some((file) => file.path === "schema/pharn-loop.v1.json")) {
    throw new Error("the tarball has no schema/pharn-loop.v1.json: add schema to files in package.json");
  }
  // The agent port validates a build turn's reply against the reply schema, which it reads when it is made.
  if (!files.some((file) => file.path === "schema/pharn-loop-reply.v1.json")) {
    throw new Error("the tarball has no schema/pharn-loop-reply.v1.json: add schema to files in package.json");
  }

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
  if (outDir !== null) {
    mkdirSync(outDir, { recursive: true });
    const kept = join(outDir, filename);
    copyFileSync(tarball, kept);
    console.log(`kept ${kept}`);
  }
} catch (error) {
  failed = true;
  console.error(`check-pack: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
