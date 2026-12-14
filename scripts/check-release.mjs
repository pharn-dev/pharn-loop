// Checks a published version against the public npm registry: the `Release smoke` job of release.yml runs it after the
// publish, and a person can run it by hand. It works in a new temporary directory with an empty npm cache and an empty
// global prefix, never in the checkout, and checks, in order, stopping at the first failure:
//   1. `npx --yes <pkg>@<version> --version`, run from an empty directory, prints the version;
//   2. `npx --yes <pkg> --version` prints it too, so `latest` is the release;
//   3. the registry lists an SLSA provenance attestation for the version;
//   4. the attestation names the package and the version;
//   5. with --tarball: npm serves that very file (dist.integrity) and the attestation names it (its sha512);
//   6. with --commit: the attestation was made by this repository's release.yml on main, from that commit;
//   7. `npm audit signatures`, in a project that installs the version, verifies the registry signatures and the
//      attestation's signature.
// It first waits, at most 10 minutes for each, until the registry answers the version and `latest` is that version, so
// npx does not race the registry's cache. --package checks another package than the one in package.json, so the script
// itself can be checked before pharn-loop has a release. Node built-ins and the npm CLI only.
// Run from the repo root: node scripts/check-release.mjs <X.Y.Z> [--tarball <file>] [--commit <sha>] [--package <name>]
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const SLSA = "https://slsa.dev/provenance/v1";
const WORKFLOW_PATH = ".github/workflows/release.yml";
const WORKFLOW_REF = "refs/heads/main";
const POLL_MS = 15_000;
const WAIT_MS = 10 * 60_000;
const USAGE = "usage: node scripts/check-release.mjs <X.Y.Z> [--tarball <file>] [--commit <sha>] [--package <name>]";

let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: { tarball: { type: "string" }, commit: { type: "string" }, package: { type: "string" } },
  });
} catch (error) {
  console.error(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
  process.exit(2);
}
const { positionals, values } = parsed;
const version = positionals[0];
if (
  positionals.length !== 1 ||
  !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(version) ||
  (values.commit !== undefined && !/^[0-9a-f]{40}$/.test(values.commit)) ||
  values.tarball === "" ||
  values.package === ""
) {
  console.error(USAGE);
  process.exit(2);
}

const manifest = values.package === undefined || values.commit !== undefined ? readManifest() : null;
const pkg = values.package ?? manifest.name;
const tarball = values.tarball === undefined ? null : resolve(values.tarball);
// The repository the attestation must name: package.json's repository.url without `git+` and `.git`.
const repository =
  values.commit === undefined
    ? null
    : String(manifest.repository?.url ?? manifest.repository ?? "")
        .replace(/^git\+/, "")
        .replace(/\.git$/, "");

function readManifest() {
  return JSON.parse(readFileSync("package.json", "utf8"));
}

const work = mkdtempSync(join(tmpdir(), "pharn-loop-release-"));
const emptyDir = join(work, "empty");
const projectDir = join(work, "project");
// An empty cache and an empty global prefix: npx runs a command it finds among the global packages before it asks the
// registry, so a `<pkg>` installed globally on this machine would otherwise pass check 2.
const env = {
  ...process.env,
  npm_config_cache: join(work, "npm-cache"),
  npm_config_prefix: join(work, "prefix"),
  npm_config_update_notifier: "false",
  npm_config_fund: "false",
  npm_config_audit: "false",
};

function run(command, args, cwd, timeout = 180_000) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8", timeout });
  if (result.error) throw new Error(`${command} ${args.join(" ")}: ${result.error.message}`);
  return result;
}

/** What `npm view <spec> <field>` prints, or why it printed nothing usable. */
function view(spec, field) {
  const result = run("npm", ["view", spec, field], emptyDir, 60_000);
  if (result.status !== 0) return `npm view exited ${result.status}: ${result.stderr.trim().split("\n")[0] ?? ""}`;
  return result.stdout.trim();
}

async function waitFor(label, read, expected) {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const seen = read();
    if (seen === expected) return;
    if (Date.now() >= deadline) {
      throw new Error(`${label}: still ${JSON.stringify(seen)} after ${WAIT_MS / 60_000} minutes, not ${expected}`);
    }
    console.log(`waiting: ${label} is ${JSON.stringify(seen)}`);
    await sleep(POLL_MS);
  }
}

function npxVersion(spec) {
  const result = run("npx", ["--yes", spec, "--version"], emptyDir);
  if (result.status !== 0 || result.stdout !== `${version}\n`) {
    throw new Error(
      `npx --yes ${spec} --version: exit ${result.status}, stdout ${JSON.stringify(result.stdout)}, ` +
        `expected ${JSON.stringify(`${version}\n`)}\n${result.stderr}`,
    );
  }
}

const ok = (message) => console.log(`ok   ${message}`);

let failed = false;
try {
  mkdirSync(emptyDir);
  mkdirSync(projectDir);

  await waitFor(`${pkg}@${version} on the registry`, () => view(`${pkg}@${version}`, "version"), version);
  npxVersion(`${pkg}@${version}`);
  ok(`npx --yes ${pkg}@${version} --version printed ${version} from an empty directory`);

  await waitFor(`the latest tag of ${pkg}`, () => view(pkg, "dist-tags.latest"), version);
  npxVersion(pkg);
  ok(`npx --yes ${pkg} --version printed ${version} from an empty directory`);

  const distRun = run("npm", ["view", `${pkg}@${version}`, "dist", "--json"], emptyDir, 60_000);
  if (distRun.status !== 0)
    throw new Error(`npm view ${pkg}@${version} dist: exit ${distRun.status}\n${distRun.stderr}`);
  const dist = JSON.parse(distRun.stdout);
  if (dist.attestations?.provenance?.predicateType !== SLSA || typeof dist.attestations.url !== "string") {
    throw new Error(`${pkg}@${version} has no ${SLSA} attestation: ${JSON.stringify(dist.attestations ?? null)}`);
  }
  ok(`${pkg}@${version} lists a provenance attestation`);

  const response = await fetch(dist.attestations.url, { redirect: "error", signal: AbortSignal.timeout(30_000) });
  if (response.status !== 200) throw new Error(`${dist.attestations.url}: HTTP ${response.status}`);
  const bundle = (await response.json()).attestations?.find((attestation) => attestation.predicateType === SLSA);
  if (bundle === undefined) throw new Error(`${dist.attestations.url} holds no ${SLSA} attestation`);
  const statement = JSON.parse(Buffer.from(bundle.bundle.dsseEnvelope.payload, "base64").toString("utf8"));
  const [subject] = statement.subject ?? [];
  const purl = `pkg:npm/${pkg.replace(/^@/, "%40")}@${version}`;
  if (subject?.name !== purl) throw new Error(`the attestation names ${JSON.stringify(subject?.name)}, not ${purl}`);
  ok(`the attestation names ${purl}`);

  if (tarball !== null) {
    const bytes = readFileSync(tarball);
    const hex = createHash("sha512").update(bytes).digest("hex");
    const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
    if (dist.integrity !== integrity) {
      throw new Error(`npm serves ${dist.integrity}, not ${tarball} (${integrity})`);
    }
    if (subject.digest?.sha512 !== hex) {
      throw new Error(`the attestation names sha512 ${subject.digest?.sha512}, not ${tarball} (${hex})`);
    }
    ok(`npm serves ${tarball}, and the attestation names it`);
  }

  if (values.commit !== undefined) {
    const build = statement.predicate?.buildDefinition;
    const workflow = build?.externalParameters?.workflow;
    const commit = build?.resolvedDependencies?.[0]?.digest?.gitCommit;
    const want = { repository, path: WORKFLOW_PATH, ref: WORKFLOW_REF, commit: values.commit };
    const got = { repository: workflow?.repository, path: workflow?.path, ref: workflow?.ref, commit };
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      throw new Error(`the attestation was made by ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
    }
    ok(`the attestation was made by ${repository}/${WORKFLOW_PATH} on main from ${values.commit}`);
  }

  const init = run("npm", ["init", "-y"], projectDir, 60_000);
  if (init.status !== 0) throw new Error(`npm init -y: exit ${init.status}\n${init.stderr}`);
  const install = run("npm", ["install", "--ignore-scripts", `${pkg}@${version}`], projectDir);
  if (install.status !== 0) throw new Error(`npm install ${pkg}@${version}: exit ${install.status}\n${install.stderr}`);
  const audit = run("npm", ["audit", "signatures"], projectDir);
  if (audit.status !== 0) throw new Error(`npm audit signatures: exit ${audit.status}\n${audit.stdout}${audit.stderr}`);
  ok(`npm audit signatures: ${audit.stdout.trim().split("\n").filter(Boolean).join("; ")}`);
} catch (error) {
  failed = true;
  console.error(`check-release: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
