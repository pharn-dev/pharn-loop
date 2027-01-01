import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { createAgentPort, readsReplies } from "../../src/agents/index.js";
import { branchName } from "../../src/branch.js";
import { type Context, changedFiles, type Io, main, nonTestFiles } from "../../src/cli.js";
import { createCommandPorts, endGroup, isAlive, processStart } from "../../src/command-ports.js";
import { CONFIG_PATH } from "../../src/config.js";
import type { RunOptions } from "../../src/driver/driver.js";
import type { Ports } from "../../src/driver/ports.js";
import { newRunId } from "../../src/driver/run-id.js";
import { createStore, runsDir, type Store } from "../../src/driver/run-store.js";
import {
  type GateSandbox,
  isAgentTurn,
  parseState,
  type RunState,
  type StepRecord,
  SWAP_OUTCOMES,
} from "../../src/driver/state.js";
import { gitSettings, settingChanges } from "../../src/gate/git-settings.js";
import { clearJunit, readJunit } from "../../src/gate/junit.js";
import {
  checkCommand,
  createCheckPort,
  PHARN_GUARD_CONFIG,
  PHARN_GUARD_VERSION,
  STRICT_POLICY_FILE,
  STRICT_SIGNALS,
  TEST_INTEGRITY_MODE,
} from "../../src/gate/pharn-guard.js";
import { hidingRefs, refIds, refsLeft, refsOf } from "../../src/gate/refs.js";
import { findSandbox } from "../../src/gate/sandbox.js";
import { otherGitDir, readAsShown, replacedObjects } from "../../src/gate/shown.js";
import { createSwapPort, FILTERED_FILE, NOT_ONE_COMMAND } from "../../src/gate/swap.js";
import { createGateChangesPort, createWatchAfterSetupPort, gateWatch, ignoredGateFiles } from "../../src/gate/watch.js";
import { fileStats, writtenFiles } from "../../src/gate/writes.js";
import { createGit, judgingGit } from "../../src/git.js";
import { type LeftRefs, leftRefs } from "../../src/left-refs.js";
import { leftSince, stepMark } from "../../src/left-running.js";
import { type LeftSettings, leftSettings } from "../../src/left-settings.js";
import { copyRepositoryObjects } from "../../src/objects.js";
import { sealsDir } from "../../src/run-seal.js";
import { isTestFile } from "../../src/test-files.js";
import { markIdle, touchedSince } from "../../src/work-tree-files.js";
import { worktreePath } from "../../src/worktree-path.js";
import { GREEN_PHARN_GUARD } from "./fake-pharn-guard.js";
import { createFixtureRepo, type FixtureRepo, isolatedGitEnv, NO_HOME } from "./fixture-repo.js";

// Helpers for driver tests that run in the test process, so that coverage sees the driver's code.

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** The coverage report a test run names when its command line does not. */
export const TEST_COVERAGE = "coverage.info";

/** A small lcov report: what a fixture's gate commands write at `TEST_COVERAGE`. */
export const TEST_LCOV = "TN:\nSF:code.txt\nDA:1,1\nLF:1\nLH:1\nend_of_record\n";

/** Where a fixture repository keeps `TEST_LCOV`, for a gate command to copy. */
export const FIXTURE_LCOV = "fixture.lcov";

/**
 * A gate command that passes and writes the coverage report, as a project's tests do. The driver removes the report
 * before each round, so a run started from the command line needs one such command to pass the check.
 */
export const WRITES_COVERAGE = `cp ${FIXTURE_LCOV} ${TEST_COVERAGE}`;

/**
 * An agent command that leaves a change: it writes `feature.txt`. A turn after which the run's commits hold the base's
 * tree is red before the gate (E12), so a run that needs a gate round after its turns needs an agent that changes a file.
 */
export const WRITES_FEATURE = "printf 'built\\n' > feature.txt";

/**
 * A fixture repository for runs: `files`, `FIXTURE_LCOV`, and a `.gitignore` that ignores the coverage report at
 * `TEST_COVERAGE`, which no commit holds: a round's gate commands write it (`WRITES_COVERAGE`, or the ports of
 * `fixturePorts`).
 */
export function driverRepo(files: Readonly<Record<string, string>> = { "README.md": "# fixture\n" }): FixtureRepo {
  return createFixtureRepo({ ".gitignore": `${TEST_COVERAGE}\n`, [FIXTURE_LCOV]: TEST_LCOV, ...files });
}

/**
 * `env` for a run whose gate command starts npm: npm reads no user configuration, writes no log file and checks for no
 * update, so a developer's ~/.npmrc cannot change a test and nothing lands in ~/.npm, as `isolatedGitEnv()` does for git.
 */
export function npmEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, npm_config_userconfig: devNull, npm_config_logs_max: "0", npm_config_update_notifier: "false" };
}

/**
 * Runs the command line in the test process. Given a fixture repository, in its work tree with its environment, so the
 * run's worktree goes in its state home; given a directory, there with `env`, by default the isolated git environment.
 * pharn-guard is `pharnGuard`, by default a fake that passes every check (`fake-pharn-guard.ts`), and a `run` that names
 * no `--coverage` gets `--coverage coverage.info`, as every run needs one: give `--coverage` to test the option itself.
 * Standard input holds `stdin`, by default nothing: a test never reads the test runner's own. The account's home is the
 * fixture repository's, and for a directory one that cannot be created: never the developer's own.
 */
export async function runCli(
  argv: readonly string[],
  at: string | FixtureRepo,
  env: NodeJS.ProcessEnv = typeof at === "string" ? isolatedGitEnv() : at.env,
  pharnGuard: readonly [string, ...string[]] = GREEN_PHARN_GUARD,
  stdin: string | Uint8Array | AsyncIterable<Uint8Array> = "",
): Promise<CliResult> {
  const cwd = typeof at === "string" ? at : at.dir;
  let stdout = "";
  let stderr = "";
  const io: Io = {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  };
  const home = typeof at === "string" ? NO_HOME : at.home;
  const context: Context = {
    cwd,
    env,
    pharnGuard,
    home,
    stdin: typeof stdin === "string" || stdin instanceof Uint8Array ? Readable.from([Buffer.from(stdin)]) : stdin,
  };
  const hasCoverage = argv.some((arg) => arg === "--coverage" || arg.startsWith("--coverage="));
  const args = argv[0] === "run" && !hasCoverage ? [...argv, "--coverage", TEST_COVERAGE] : argv;
  const code = await main(args, io, context);
  return { code, stdout, stderr };
}

/** The built binary. */
export const BIN = fileURLToPath(new URL("../../dist/bin.js", import.meta.url));

/**
 * Runs the built binary in the fixture repository, in a process group of its own, for a run whose first gits leave a
 * process running: in the test process that one is in a group all test files share, where a `run` of another file could
 * not tell it from its own and would refuse. A shell starts it, once it has run `first` in the same group, or starts
 * `under`, a program and its arguments, with the binary's command line after them.
 */
export async function runBinary(
  argv: readonly string[],
  repo: FixtureRepo,
  env: NodeJS.ProcessEnv = repo.env,
  first = ":",
  under: readonly string[] = [],
): Promise<CliResult> {
  if (!existsSync(BIN)) throw new Error(`${BIN} is missing: run \`pnpm build\` (\`pnpm test\` does it first)`);
  const args = argv[0] !== "run" || argv.includes("--coverage") ? argv : [...argv, "--coverage", TEST_COVERAGE];
  const stdio: ["ignore", "pipe", "pipe"] = ["ignore", "pipe", "pipe"];
  const child = spawn("/bin/sh", ["-c", `${first}\n"$@"`, "sh", ...under, process.execPath, BIN, ...args], {
    cwd: repo.dir,
    env,
    detached: true,
    stdio,
  });
  const exited = new Promise<number | null>((resolve, reject) => child.on("error", reject).on("exit", resolve));
  const [stdout, stderr, code] = await Promise.all([text(child.stdout), text(child.stderr), exited]);
  if (code === null) throw new Error(`the binary was killed: ${stderr}`);
  return { code, stdout, stderr };
}

/** The run id that `run` printed on its first line. */
export function printedRunId(stdout: string): string {
  const [first = ""] = stdout.split("\n");
  if (!first.startsWith("run ")) throw new Error(`no run id in ${JSON.stringify(stdout)}`);
  return first.slice("run ".length);
}

/** The directory that holds the runs of the fixture repository. */
export function fixtureRunsDir(repo: FixtureRepo): string {
  return runsDir(join(repo.dir, ".git"));
}

/** The line with which `status` says how the run `id` stopped. */
export async function stopShown(repo: FixtureRepo, id: string): Promise<string> {
  const { stdout } = await runCli(["status", id], repo);
  return stdout.split("\n").find((line) => line.startsWith("stop: ")) ?? stdout;
}

export function readRunState(repo: FixtureRepo, id: string): RunState {
  return parseState(readFileSync(join(fixtureRunsDir(repo), id, "state.json"), "utf8"));
}

/** The run store of the fixture repository, with the seals of its runs in the fixture's account home. */
export function fixtureStore(repo: FixtureRepo): Store {
  const commonDir = join(repo.dir, ".git");
  return createStore(commonDir, sealsDir(repo.home, commonDir));
}

/** What the runs of the fixture repository keep of its hooks and git settings for the next one, beside their seals. */
export function fixtureLeft(repo: FixtureRepo, say?: (text: string) => void): LeftSettings {
  const commonDir = join(repo.dir, ".git");
  return leftSettings(sealsDir(repo.home, commonDir), commonDir, repo.env, say);
}

/** What the runs of the fixture repository keep of where they found its refs, beside that. */
export function fixtureLeftRefs(repo: FixtureRepo, say?: (text: string) => void): LeftRefs {
  return leftRefs(sealsDir(repo.home, join(repo.dir, ".git")), say);
}

/**
 * Writes `state` as the run's state, through the store, which seals it: a state a test plants as the driver would have
 * left it. A test that plants a state pharn-loop did not write writes the file itself.
 */
export function writeRunState(repo: FixtureRepo, state: RunState): void {
  fixtureStore(repo).write(state);
}

export function readRunLog(repo: FixtureRepo, id: string): StepRecord[] {
  const path = join(fixtureRunsDir(repo), id, "log.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as StepRecord);
}

/**
 * The ports the command line builds, for the fixture repository, with the output collected. Each gate command that ran
 * then writes `TEST_LCOV` at `TEST_COVERAGE`, as a project's tests write their coverage, unless `writesCoverage` is
 * false.
 */
export function fixturePorts(
  repo: FixtureRepo,
  overrides: Partial<Ports> = {},
  { writesCoverage = true, filtersLimitMs }: { writesCoverage?: boolean; filtersLimitMs?: number } = {},
): Ports & { collected: () => string } {
  const env = repo.env;
  const git = createGit(env, { ...(filtersLimitMs !== undefined && { filtersLimitMs }) });
  let collected = "";
  const { gate } = createCommandPorts(env);
  return {
    agent: createAgentPort(env),
    tests: { clear: clearJunit, read: readJunit },
    nonTestFiles: (request) => nonTestFiles(git, request),
    changedFiles: (request) => changedFiles(git, request),
    fileStats: (request) => fileStats(git, request),
    writtenFiles: (request) => writtenFiles(request),
    gate: writesCoverage
      ? {
          run: async (request) => {
            const result = await gate.run(request);
            // Only a passing gate command writes coverage: setup (`request.setup`), a failed command,
            // a timed-out command, or one that could not be spawned writes nothing.
            if (request.setup !== true && "exitCode" in result && result.exitCode === 0 && !result.timedOut) {
              writeFileSync(join(request.cwd, TEST_COVERAGE), TEST_LCOV);
            }
            return result;
          },
        }
      : gate,
    check: createCheckPort(env, GREEN_PHARN_GUARD, join(repo.dir, ".git")),
    swap: createSwapPort(env, GREEN_PHARN_GUARD, join(repo.dir, ".git")),
    store: fixtureStore(repo),
    commit: (root, branch, message, conversions, before, programs, unlisted, ledTo) => {
      const place = { root: join(repo.dir, ".git"), branch };
      return git.commitAll(root, message, conversions, before, undefined, programs, place, unlisted, ledTo);
    },
    cleanPrograms: (root) => git.cleanPrograms(root),
    unlisted: (root) => git.unlisted(root),
    checkOutAlone: ({ root, ...request }) => git.checkOutAlone(join(repo.dir, ".git"), root, request),
    copyObjects: ({ commits, trees }) => copyRepositoryObjects(env, join(repo.dir, ".git"), commits, trees),
    copyTrees: ({ commits, trees }) =>
      copyRepositoryObjects(env, join(repo.dir, ".git"), commits, trees, undefined, false),
    touchedSince: ({ root }) => touchedSince(root),
    markIdle: ({ root }) => markIdle(root),
    holdsOnly: ({ root, commit, conversions }) => git.holdsOnly(root, commit, conversions),
    descends: ({ ancestor, commit }) => git.isAncestor(join(repo.dir, ".git"), ancestor, commit),
    squashCommit: (request) => git.squashCommit(join(repo.dir, ".git"), request),
    squash: (request) => git.squash(join(repo.dir, ".git"), request),
    readAsShown: (request) => readAsShown(env, join(repo.dir, ".git"), request),
    otherGitDir: () => otherGitDir(join(repo.dir, ".git")),
    replacedObjects: ({ base }) => replacedObjects(env, join(repo.dir, ".git"), base),
    head: (root) => git.head(root),
    tree: (root, conversions) => git.tree(root, conversions),
    treeWithout: (root, paths, conversions) => git.treeWithout(root, paths, conversions),
    watchAfterSetup: createWatchAfterSetupPort(git),
    gateChanges: createGateChangesPort(git),
    ignoredGateFiles: ({ root, watch }) => ignoredGateFiles(git, root, watch),
    gitSettings: ({ root, of, keep }) => gitSettings(root, env, { of, keep, record: true }),
    gitSettingChanges: async ({ root, of, keep, before, leaves }) =>
      settingChanges(before, await gitSettings(root, env, { of, keep, before }), leaves),
    refs: ({ root }) => refsOf(root, env, undefined, fixtureLeftRefs(repo).known()),
    refIds: ({ root }) => refIds(root, env),
    hidingRefs: ({ root, ...request }) => hidingRefs(root, env, request),
    refsLeft: ({ root, ...request }) => refsLeft(root, env, request),
    changedBeside: async () => null,
    settingsLeft: fixtureLeft(repo, (text) => {
      collected += text;
    }),
    foundRefs: fixtureLeftRefs(repo, (text) => {
      collected += text;
    }),
    foundByRuns: ({ id, now }) => fixtureLeftRefs(repo).takeOver(id, now, (_, does) => does()),
    unrecordedSubmodules: ({ root, treeish, conversions, objects }) =>
      git.unrecordedSubmodules(root, treeish, conversions, objects),
    alteredSubmodules: ({ root, treeish, objects }) => git.alteredSubmodules(root, treeish, objects),
    notCheckedOut: ({ root, treeish, before, leftOut, objects }) =>
      git.notCheckedOut(root, treeish, before, leftOut, objects),
    leftOutFiles: ({ root, beforeSetup }) => git.leftOut(root, beforeSetup),
    now: () => new Date().toISOString(),
    monotonicMs: () => performance.now(),
    isAlive,
    processStart,
    endGroup,
    leftSince,
    stepMark,
    selfPid: process.pid,
    output: (chunk) => {
      collected += chunk;
    },
    collected: () => collected,
    ...overrides,
  };
}

/** The (kind, iteration, command, exit code) of each step: what two runs of the same scenario must share. */
export function stepTrace(steps: readonly StepRecord[]): string[] {
  return steps.map((step) => `${step.kind} ${step.iteration} ${step.command} -> ${step.exitCode}`);
}

/**
 * The options of a new run in the fixture repository, as `pharn-loop run` makes them: a new id, and a worktree on the
 * run's branch at HEAD, created here. Fields can be replaced; the agent is the command template `WRITES_FEATURE`, the
 * gate `true` and the entry limit a minute unless given.
 */
/** The gate's sandbox `run` finds on this host, as the run's state keeps it. Throws when there is none. */
export function hostSandbox(): GateSandbox {
  const found = findSandbox(process.env);
  if ("problem" in found) throw new Error(`the gate's sandbox does not run here: ${found.problem}`);
  return found;
}

export function fixtureRun(repo: FixtureRepo, overrides: Partial<RunOptions> = {}): RunOptions {
  const git = createGit(repo.env, { fetches: true });
  const id = newRunId();
  const task = overrides.task ?? "Remove the bug";
  const base = git.head(repo.dir);
  const root = worktreePath(repo.env, git.commonDir(repo.dir), id);
  const branch = branchName(task, id);
  const conversions = git.addWorktree(repo.dir, root, branch, base);
  return {
    id,
    task,
    criteria: [],
    base,
    root,
    branch,
    setup: null,
    adapter: "command",
    agent: WRITES_FEATURE,
    model: null,
    // As the command line sets it: the port reads replies from a named agent, never from a command template.
    replies: readsReplies(overrides.adapter ?? "command"),
    agentTimeoutMs: 60_000,
    where: "ci",
    unattended: true,
    hostAccepted: false,
    git: judgingGit(repo.env),
    // As the command line finds it with no configuration: the gate's sandbox of this platform.
    gateSandbox: hostSandbox(),
    gates: ["true"],
    gatePath: [],
    coverage: TEST_COVERAGE,
    junit: [],
    // As the command line works it out: no package script for `--gate true`, and the default gate files.
    watch: gateWatch(git.showFile(repo.dir, base, "package.json"), [], overrides.gates ?? ["true"], []),
    // As the command line sets it with no configuration: the strict policy on.
    checker: {
      version: PHARN_GUARD_VERSION,
      command: checkCommand(base, TEST_COVERAGE, []),
      policy: STRICT_POLICY_FILE,
    },
    conversions,
    testFirst: "auto",
    entryTimeoutMs: 60_000,
    gateFloorMs: 120_000,
    cap: 3,
    ...overrides,
  };
}

/**
 * The lines `run`, `status` and `resume` print about where a run's work is, as the command line writes them, with the
 * lines about its configuration. Git reads the run's worktree, so it must still be there.
 */
export function whereLines(state: RunState): string {
  let lines = `branch: ${state.branch}\nworktree: ${state.root}\n${placeLines(state)}`;
  if (state.stop?.stop === "green") {
    lines += state.squash === null ? `not squashed: pharn-loop resume ${state.id}\n` : `squash: ${state.squash}\n`;
  } else if (state.stop !== null) {
    const last = state.steps.at(-1);
    if ((last?.kind === "check" || last?.kind === "check-tests") && last.report !== null) {
      lines += `check report: ${last.report}\n`;
    }
  }
  return (
    lines +
    baseRedLine(state) +
    testIntegrityLines(state) +
    gateSandboxLine(state) +
    configLines(state) +
    testFirstLines(state) +
    swapLines(state)
  );
}

/** The line that says what to do about a red base that holds code, as the command line writes it (CORE-1925). */
function baseRedLine(state: RunState): string {
  if (state.stop?.cause !== "base-red") return "";
  const packages =
    state.setup === null
      ? `; a run's worktree has no installed packages: setup in ${CONFIG_PATH}, such as "npm ci", installs them`
      : "";
  return `next: make the gate pass on the commit you start from, commit that, and start the run again${packages}\n`;
}

/** The line of a run's summary about the sandbox its gate commands run in, as the command line writes it. */
export function gateSandboxLine(state: RunState): string {
  if (state.gateSandbox === null) return `gate sandbox: off: gateSandbox is false in ${CONFIG_PATH} at ${state.base}\n`;
  return `gate sandbox: ${state.gateSandbox.kind === "bwrap" ? "bubblewrap" : "sandbox-exec"}\n`;
}

/** The lines of a run's summary about the swap check, as the command line writes them. */
export function swapLines(state: RunState): string {
  const swap = state.swap;
  if (swap === null) return "";
  if (swap.kind === "off") {
    const why = {
      "no-test-command": "no test command",
      "not-one-command": NOT_ONE_COMMAND,
      "filtered-file": FILTERED_FILE,
    }[swap.why];
    return `swap: off, ${why}\n`;
  }
  const counted = SWAP_OUTCOMES.filter((outcome) => swap.outcomes[outcome] > 0).map(
    (outcome) => `${swap.outcomes[outcome]} ${outcome}`,
  );
  const more = swap.truncated ? ", and more not listed" : "";
  const cases = counted.length === 0 ? "" : `; on the base: ${counted.join(", ")}${more}`;
  const report = state.steps.findLast((step) => step.kind === "swap")?.report ?? null;
  return (
    `swap: ${swap.result}${swap.reason === null ? "" : ` (${swap.reason})`}${cases}\n` +
    (counted.length > 0 && swap.lockfileChanged
      ? "swap dependencies: a lockfile changed, and the old code ran with the run's installed packages\n"
      : "") +
    (report === null ? "" : `swap report: ${report}\n`)
  );
}

/** The lines of a run's summary about test-first, as the command line writes them. */
export function testFirstLines(state: RunState): string {
  const result = state.testFirst.result;
  if (result === null) return "";
  if (result.kind === "off") {
    const why = {
      never: "testFirst is never",
      "no-test-command": "no test command",
      "no-test-ran": "the test command ran no test",
      "no-behaviour": "no behaviour to test, as the test turn answered",
    }[result.why];
    return `testFirst: off, ${why}\n`;
  }
  const how = [
    ...(result.assertion > 0 ? [`${result.assertion} by an assertion`] : []),
    ...(result.missing > 0 ? [`${result.missing} because the code under test does not exist yet`] : []),
  ];
  const tip = state.squash ?? state.steps.findLast((step) => step.commit !== null)?.commit ?? null;
  const git = createGit(isolatedGitEnv());
  const changed = tip === null ? [] : git.changedPaths(state.root, result.commit, tip, [":(top)"]).filter(isTestFile);
  return `testFirst: red, ${how.join(", ")}\ntests changed after the test turn: ${changed.length === 0 ? "none" : changed.join(", ")}\n`;
}

/**
 * The lines of a run's summary about test integrity, as the command line writes them: the mode, whether the strict
 * policy applies, and what the last check after entry only warned about, unless an agent turn ran after it.
 */
export function testIntegrityLines(state: RunState): string {
  let lines =
    state.checker.policy === null
      ? `test integrity: ${TEST_INTEGRITY_MODE}; strict policy off: strictTestIntegrity is false in ${CONFIG_PATH} at ${state.base}\n`
      : `test integrity: ${TEST_INTEGRITY_MODE}, strict policy: ${STRICT_SIGNALS.join(", ")} ${TEST_INTEGRITY_MODE}\n`;
  for (const warning of lastWarnings(state)) lines += `check warning: ${warning}\n`;
  return lines;
}

/**
 * What the run's last check after entry only warned about, or none when an agent turn ran after it: its findings may
 * not hold for the tree that turn left. After a red test turn, what the check against the test turn's commit that
 * followed it warned about too: pharn-guard sees a test the test turn wrote changed only from there.
 */
function lastWarnings(state: RunState): readonly string[] {
  const at = state.steps.findLastIndex((step) => step.kind === "check" && step.iteration > 0);
  if (at === -1) return [];
  const after = state.steps.slice(at + 1);
  if (after.some((step) => isAgentTurn(step.kind))) return [];
  const againstTests = after.find((step) => step.kind === "check-tests")?.warnings ?? [];
  return [...new Set([...(state.steps[at]?.warnings ?? []), ...againstTests])];
}

/**
 * The lines of `run`, `status` and a run's summary that say where the run executes and whether it is unattended, as the
 * command line writes them: a run of the fixture environment is in a CI job (`isolatedGitEnv`).
 */
export function placeLines(state: Pick<RunState, "where" | "unattended" | "hostAccepted" | "hostAcceptedAt">): string {
  const accepted =
    state.hostAcceptedAt === undefined
      ? "with --accept-host-execution"
      : `for this repository on ${state.hostAcceptedAt}`;
  const where =
    state.where === "local" && state.hostAccepted ? `local (host execution accepted ${accepted})` : state.where;
  return `where: ${where}\nunattended: ${state.unattended ? "yes" : "no"}\n`;
}

/** The place lines of a run in the fixture environment: a GitHub-hosted runner. */
export const CI_LINES = "where: ci\nunattended: yes\n";

/** The lines of a run's summary about its configuration, as the command line writes them. */
export function configLines(state: RunState): string {
  const git = createGit(isolatedGitEnv());
  const base = state.base;
  let lines: string;
  try {
    lines =
      git.showFile(state.root, base, CONFIG_PATH) === null
        ? `config: none at ${base}: the command line's options only\n`
        : `config: ${CONFIG_PATH} at ${base}\n`;
  } catch (error) {
    lines = `config: cannot be read at ${base}: ${error instanceof Error ? error.message : String(error)}\n`;
  }
  const tip = state.squash ?? state.steps.findLast((step) => step.commit !== null)?.commit ?? null;
  const partial = state.squash === null && state.steps.length > 0 && state.steps.at(-1)?.commit === null;
  if (tip !== null) {
    const changed = git.changedPaths(state.root, base, tip, [CONFIG_PATH, PHARN_GUARD_CONFIG]);
    const atBase = (path: string): boolean => git.showFile(state.root, base, path) !== null;
    if (changed.includes(CONFIG_PATH)) {
      lines += atBase(CONFIG_PATH)
        ? `the run changed ${CONFIG_PATH}: not read; the copy at ${base} configured the run\n`
        : `the run added ${CONFIG_PATH}: not read; there is none at ${base}: the command line's options configured the run\n`;
    }
    if (changed.includes(PHARN_GUARD_CONFIG)) {
      lines += atBase(PHARN_GUARD_CONFIG)
        ? `the run changed ${PHARN_GUARD_CONFIG}: not read; pharn-guard read the copy at ${base}\n`
        : `the run added ${PHARN_GUARD_CONFIG}: not read; there is none at ${base}: pharn-guard read none\n`;
    }
  }
  if (partial)
    lines += `config edits: read ${tip === null ? "from no commit" : `up to ${tip}`}: the last step recorded none\n`;
  return lines;
}
