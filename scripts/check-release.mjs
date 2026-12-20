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
// It waits, at most 10 minutes for each, until the registry answers the version, `latest` is that version, and the
// attestations it lists are served: the registry shows each at its own time after a publish (the first smoke of 0.2.0
// failed on an attestations URL that still answered 404). --package checks another package than the one in package.json, so the script
// itself can be checked before pharn-loop has a release. Checks 3 to 6 read no network themselves: they are exported,
// like the wait for the attestations, and test/unit/check-release.test.ts imports them. Node built-ins and the npm CLI only.
// Run from the repo root: node scripts/check-release.mjs <X.Y.Z> [--tarball <file>] [--commit <sha>] [--package <name>]
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const SLSA = "https://slsa.dev/provenance/v1";
export const WORKFLOW_PATH = ".github/workflows/release.yml";
export const WORKFLOW_REF = "refs/heads/main";
const POLL_MS = 15_000;
const WAIT_MS = 10 * 60_000;
const USAGE = "usage: node scripts/check-release.mjs <X.Y.Z> [--tarball <file>] [--commit <sha>] [--package <name>]";

/** The command line as `{ version, tarball, commit, package }`, each option undefined when not given; null on bad usage. */
export function parseCommandLine(args) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: { tarball: { type: "string" }, commit: { type: "string" }, package: { type: "string" } },
    });
  } catch {
    return null;
  }
  const { positionals, values } = parsed;
  const [version] = positionals;
  if (
    positionals.length !== 1 ||
    !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(version) ||
    (values.commit !== undefined && !/^[0-9a-f]{40}$/.test(values.commit)) ||
    values.tarball === "" ||
    values.package === ""
  ) {
    return null;
  }
  return { version, tarball: values.tarball, commit: values.commit, package: values.package };
}

/** The repository an attestation must name: package.json's repository URL without `git+` and `.git`. */
export function repositoryOf(manifest) {
  return String(manifest.repository?.url ?? manifest.repository ?? "")
    .replace(/^git\+/, "")
    .replace(/\.git$/, "");
}

/** The package URL that npm's attestation names as its subject: a scope's `@` is written `%40`. */
export function purlOf(pkg, version) {
  return `pkg:npm/${pkg.replace(/^@/, "%40")}@${version}`;
}

/** The URL of the attestations that `npm view <spec> dist --json` lists, when it lists an SLSA provenance; else throws. */
export function provenanceUrl(dist, spec) {
  if (dist?.attestations?.provenance?.predicateType !== SLSA || typeof dist.attestations.url !== "string") {
    throw new Error(`${spec} has no ${SLSA} attestation: ${JSON.stringify(dist?.attestations ?? null)}`);
  }
  return dist.attestations.url;
}

/** The SLSA provenance statement in the registry's answer for the attestations URL, decoded; throws when it has none. */
export function slsaStatement(answer, url) {
  const bundle = answer?.attestations?.find((attestation) => attestation.predicateType === SLSA);
  const payload = bundle?.bundle?.dsseEnvelope?.payload;
  if (typeof payload !== "string") throw new Error(`${url} holds no ${SLSA} attestation`);
  return JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
}

/**
 * The registry's answer for the attestations `url`. A 404 is an attestation it does not serve yet: it is asked again
 * every 15 seconds, for at most 10 minutes. Any other status, or no answer, throws at once. `ports` replaces the
 * network, the clock, the sleep and the log in the tests.
 */
export async function readAttestations(url, ports = {}) {
  const { fetch: get = fetch, now = Date.now, sleep: wait = sleep, log = console.log } = ports;
  const deadline = now() + WAIT_MS;
  for (;;) {
    const response = await get(url, { redirect: "error", signal: AbortSignal.timeout(30_000) });
    if (response.status === 200) return await response.json();
    if (response.status !== 404) throw new Error(`${url}: HTTP ${response.status}`);
    if (now() >= deadline) throw new Error(`${url}: still HTTP 404 after ${WAIT_MS / 60_000} minutes`);
    log(`waiting: ${url} is HTTP 404`);
    await wait(POLL_MS);
  }
}

/**
 * Checks 4 to 6 on the provenance `statement` of `pkg`@`version`, whose `npm view ... dist --json` is `dist`. With
 * `tarball` (its bytes and its name): npm serves those bytes and the statement names them. With `commit` (and
 * `repository`): the statement was made by `repository`'s release workflow on main from that commit. Returns one line
 * per check that passed; throws at the first that fails.
 */
export function checkStatement(statement, { pkg, version, dist, tarball = null, repository = null, commit = null }) {
  const passed = [];
  const [subject] = statement?.subject ?? [];
  const purl = purlOf(pkg, version);
  if (subject?.name !== purl) throw new Error(`the attestation names ${JSON.stringify(subject?.name)}, not ${purl}`);
  passed.push(`the attestation names ${purl}`);

  if (tarball !== null) {
    const hex = createHash("sha512").update(tarball.bytes).digest("hex");
    const integrity = `sha512-${createHash("sha512").update(tarball.bytes).digest("base64")}`;
    if (dist?.integrity !== integrity) {
      throw new Error(`npm serves ${dist?.integrity}, not ${tarball.name} (${integrity})`);
    }
    if (subject.digest?.sha512 !== hex) {
      throw new Error(`the attestation names sha512 ${subject.digest?.sha512}, not ${tarball.name} (${hex})`);
    }
    passed.push(`npm serves ${tarball.name}, and the attestation names it`);
  }

  if (commit !== null) {
    const build = statement.predicate?.buildDefinition;
    const workflow = build?.externalParameters?.workflow;
    const want = { repository, path: WORKFLOW_PATH, ref: WORKFLOW_REF, commit };
    const got = {
      repository: workflow?.repository,
      path: workflow?.path,
      ref: workflow?.ref,
      commit: build?.resolvedDependencies?.[0]?.digest?.gitCommit,
    };
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      throw new Error(`the attestation was made by ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
    }
    passed.push(`the attestation was made by ${repository}/${WORKFLOW_PATH} on main from ${commit}`);
  }
  return passed;
}

/** Runs the checks against the registry; returns the exit code. */
async function main(args) {
  const options = parseCommandLine(args);
  if (options === null) {
    console.error(USAGE);
    return 2;
  }
  const { version, commit = null } = options;
  const manifest =
    options.package === undefined || commit !== null ? JSON.parse(readFileSync("package.json", "utf8")) : null;
  const pkg = options.package ?? manifest.name;
  const tarballPath = options.tarball === undefined ? null : resolve(options.tarball);
  const repository = commit === null ? null : repositoryOf(manifest);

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

  const run = (command, commandArgs, cwd, timeout = 180_000) => {
    const result = spawnSync(command, commandArgs, { cwd, env, encoding: "utf8", timeout });
    if (result.error) throw new Error(`${command} ${commandArgs.join(" ")}: ${result.error.message}`);
    return result;
  };

  // What `npm view <spec> <field>` prints, or why it printed nothing usable.
  const view = (spec, field) => {
    const result = run("npm", ["view", spec, field], emptyDir, 60_000);
    if (result.status !== 0) return `npm view exited ${result.status}: ${result.stderr.trim().split("\n")[0] ?? ""}`;
    return result.stdout.trim();
  };

  const waitFor = async (label, read, expected) => {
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
  };

  const npxVersion = (spec) => {
    const result = run("npx", ["--yes", spec, "--version"], emptyDir);
    if (result.status !== 0 || result.stdout !== `${version}\n`) {
      throw new Error(
        `npx --yes ${spec} --version: exit ${result.status}, stdout ${JSON.stringify(result.stdout)}, ` +
          `expected ${JSON.stringify(`${version}\n`)}\n${result.stderr}`,
      );
    }
  };

  const ok = (message) => console.log(`ok   ${message}`);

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
    if (distRun.status !== 0) {
      throw new Error(`npm view ${pkg}@${version} dist: exit ${distRun.status}\n${distRun.stderr}`);
    }
    const dist = JSON.parse(distRun.stdout);
    const url = provenanceUrl(dist, `${pkg}@${version}`);
    ok(`${pkg}@${version} lists a provenance attestation`);

    const statement = slsaStatement(await readAttestations(url), url);
    const tarball = tarballPath === null ? null : { name: tarballPath, bytes: readFileSync(tarballPath) };
    for (const line of checkStatement(statement, { pkg, version, dist, tarball, repository, commit })) ok(line);

    const init = run("npm", ["init", "-y"], projectDir, 60_000);
    if (init.status !== 0) throw new Error(`npm init -y: exit ${init.status}\n${init.stderr}`);
    const install = run("npm", ["install", "--ignore-scripts", `${pkg}@${version}`], projectDir);
    if (install.status !== 0) {
      throw new Error(`npm install ${pkg}@${version}: exit ${install.status}\n${install.stderr}`);
    }
    const audit = run("npm", ["audit", "signatures"], projectDir);
    if (audit.status !== 0) {
      throw new Error(`npm audit signatures: exit ${audit.status}\n${audit.stdout}${audit.stderr}`);
    }
    ok(`npm audit signatures: ${audit.stdout.trim().split("\n").filter(Boolean).join("; ")}`);
    return 0;
  } catch (error) {
    console.error(`check-release: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Whether this file is the program node runs, not a module a test imports. */
function isMain() {
  try {
    return realpathSync(process.argv[1] ?? "") === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) process.exitCode = await main(process.argv.slice(2));
