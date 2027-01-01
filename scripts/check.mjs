// Runs the checks CI runs, in CI's order, and stops at the first that fails: `pnpm check` before you push.
// Not run here: `pnpm audit` (it needs the registry), pharn-guard (it runs on a pull request) and the GitHub Apps.
// Run from the repo root: node scripts/check.mjs
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const STEPS = [
  ["Install from the lockfile, as CI does", "pnpm", ["install", "--frozen-lockfile"]],
  ["Format check", "pnpm", ["run", "format:check"]],
  ["Format and lint", "pnpm", ["run", "lint"]],
  ["Typecheck", "pnpm", ["run", "typecheck"]],
  ["Build and test, with coverage", "pnpm", ["run", "test:coverage"]],
  ["Clean build, pack, and run the tarball from an empty directory", "pnpm", ["run", "check:pack"]],
  ["The quick start's commands for a new project, to a green run", "pnpm", ["run", "check:new-project"]],
  ["Action pins", process.execPath, ["scripts/check-action-pins.mjs"]],
];

function fail(message) {
  console.error(`\ncheck: ${message}`);
  process.exit(1);
}

// CI installs the Node version in .nvmrc. A build that passes on another major version proves nothing about CI.
const ciNode = readFileSync(".nvmrc", "utf8").trim().replace(/^v/, "").split(".")[0];
const localNode = process.versions.node.split(".")[0];
if (localNode !== ciNode) {
  fail(
    `CI runs Node ${ciNode} (.nvmrc), this is Node ${process.versions.node}. Switch to Node ${ciNode} and run again.`,
  );
}

for (const [index, [title, command, args]] of STEPS.entries()) {
  console.log(`\n▶ ${index + 1}/${STEPS.length} ${title}`);
  const result = spawnSync(command, args, { stdio: "inherit" });
  if (result.error) fail(`${title}: ${result.error.message}`);
  if (result.status !== 0) fail(`${title} failed (exit ${result.status ?? result.signal}).`);
}
console.log(`\ncheck: all ${STEPS.length} steps passed on Node ${process.versions.node}.`);
