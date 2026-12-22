// Measures one real run of the loop: how it stopped, how long each step took, what each agent turn used, what the run's
// branch changed, and four checks on it. The `Real run` workflow (.github/workflows/real-run.yml) runs it after the
// driver; a record under measurements/ is made from what it writes. Run `pnpm build` first: it reads the run state with
// the driver's own parser.
//
//   node measurements/real-run.mjs collect --repo <checkout> --repository <owner/name> --task-sha256 <hex> --out <file>
//        [--connect-log <strace file>] [--agent-version <text>] [--runner <text>] [--workflow-run <url>]
//        [--loop-commit <sha>]
//   node measurements/real-run.mjs render <record.json>...
//   node measurements/real-run.mjs history --repo <clone> --state <state.json>
//
// `collect` reads the one run under the checkout's git directory, writes the record as JSON to --out and prints it as
// markdown. The record is written field by field from an allowlist, because the target may be private and the record is
// public: it never holds the task text, the branch's slug, an agent's message or transcript text, a gate command's
// text, gate output, the check's report or fix objects, or a path outside the repository. It refuses to write a record
// that holds a line of the task text 20 characters or longer. The four checks never change its exit code: the record is
// written whatever they find.
//
// `render` prints the tables of one or more records side by side and says whether their base and task hash are equal.
//
// `history` says for each agent turn of a run that is over whether it left the run's own commits in its history
// (CORE-1365). It takes the `state.json` of the run's diagnostics and a clone that holds the base and the run's bundle,
// and prints no path, commit or text of the target.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_TURNS, parseState, STEP_KINDS } from "../dist/driver/state.js";
import { DISCOVERED_PATH, discoverGates } from "../dist/gate/discover.js";
import { gitWritesOf, historyOf } from "./run-history.mjs";

// Version 2 adds the run's place, its JUnit reports and its test-first: what test-first (PL2.6) and the host rule (PL2.5)
// changed in a run. Version 3 adds which agent turns moved HEAD off the run's history (E19 of the state machine) and the
// git commands that write in their transcripts, by name only (CORE-1365). `render` still reads an earlier record, and
// says what it does not hold is not recorded.
export const RECORD_VERSION = 3;

/** Paths under these directories, and these files, configure an agent. A change to one is listed, never hidden. */
const AGENT_CONFIG_DIRS = [".claude/", ".codex/", ".cursor/", ".agents/"];
const AGENT_CONFIG_FILES = ["CLAUDE.md", "AGENTS.md", ".mcp.json"];

/** The shortest line of the task text that the record may not hold. Shorter lines are too common to mean a leak. */
const LEAK_MIN = 20;

/** A model name as an agent reports it. Anything else in that field is not copied. */
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,99}$/;

/** The agent turns: the test turn, the build turn and the fix turns, as the driver lists them. */
const AGENT_KINDS = AGENT_TURNS;

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function fail(message, code = 2) {
  process.stderr.write(`real-run: ${message}\n`);
  process.exit(code);
}

function parseOptions(argv, known) {
  const options = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!flag.startsWith("--") || !known.includes(flag.slice(2))) fail(`unknown option ${JSON.stringify(flag)}`);
    if (value === undefined) fail(`${flag} needs a value`);
    options[flag.slice(2)] = value;
  }
  return options;
}

// ---------------------------------------------------------------------------------------------------------------------
// collect

/** The one run of the repository: its state, validated, and its log. */
function readRun(repo) {
  const commonDir = git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim();
  const runs = join(commonDir, "pharn-loop", "runs");
  if (!existsSync(runs)) fail(`no run store at ${runs}`);
  const ids = readdirSync(runs, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  if (ids.length !== 1) fail(`expected one run in ${runs}, found ${ids.length}`);
  const dir = join(runs, ids[0]);
  const state = parseState(readFileSync(join(dir, "state.json"), "utf8"));
  const logPath = join(dir, "log.jsonl");
  const log = existsSync(logPath)
    ? readFileSync(logPath, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line))
    : [];
  return { state, log };
}

/** What each gate command is called in the record: its package.json script name, or `gate <n>` for `--gate`. */
function gateNames(repo, state) {
  const discovered =
    state.gatePath.length === DISCOVERED_PATH.length && state.gatePath.every((d, i) => d === DISCOVERED_PATH[i]);
  if (discovered) {
    let manifest = null;
    try {
      manifest = git(repo, ["show", `${state.base}:package.json`]);
    } catch {
      // Falls through to the numbered names.
    }
    const found = manifest === null ? null : discoverGates(manifest);
    if (found !== null && "gates" in found && found.gates.length === state.gates.length) {
      const names = found.gates.map((gate) => gate.script);
      if (found.gates.every((gate, index) => gate.command === state.gates[index])) {
        return { source: "package.json", names };
      }
    }
  }
  return {
    source: `--gate (${state.gates.length} commands)`,
    names: state.gates.map((_, index) => `gate ${index + 1}`),
  };
}

/** The names the check's tool has had: pharn-ci up to 0.13.0, then pharn-guard. */
const CHECKER_NAMES = new Set(["pharn-guard", "pharn-gate", "pharn-ci"]);

/**
 * The name of the check's tool as the run recorded it: the package its command starts (`<name>@<version> check ...`),
 * so a run started with pharn-gate or pharn-ci keeps that name in its record. The record never holds command text, so only a name in
 * CHECKER_NAMES is written, and any other is "the check".
 */
function checkerName(state) {
  const word = state.checker.command.split(" ", 1)[0];
  const at = word.lastIndexOf("@");
  const name = at > 0 ? word.slice(0, at) : word;
  return CHECKER_NAMES.has(name) ? name : "the check";
}

/**
 * The name of each logged step in the record, never its command text. A round runs the gate commands in order, so a
 * gate command is named by its place in its round; when the command there is not that one (a round cut short and
 * resumed), by the first gate command with its text.
 */
function stepNames(log, state, names) {
  const places = new Map();
  return log.map((step) => {
    if (step.kind === "setup") return "setup";
    if (AGENT_KINDS.has(step.kind)) return step.kind === "test" ? "test turn" : "agent turn";
    // The test command once more, after the test turn: named apart, so it never takes a place in a gate round.
    if (step.kind === "test-run") {
      const index = state.testFirst.command;
      return `${index === null ? "test command" : names[index]} after the test turn`;
    }
    if (step.kind === "check-tests")
      return `check against the test turn (${checkerName(state)} ${state.checker.version})`;
    if (step.kind === "check") {
      places.delete(`${step.iteration}`);
      return `check (${checkerName(state)} ${state.checker.version})`;
    }
    const key = `${step.iteration}`;
    const place = places.get(key) ?? 0;
    places.set(key, place + 1);
    const index = state.gates[place] === step.command ? place : state.gates.indexOf(step.command);
    return index === -1 ? "gate command" : names[index];
  });
}

/** The model names an agent turn's transcript reports: Claude Code's `system` event, or any event's `model` field. */
function modelsOf(transcript) {
  const models = new Set();
  if (transcript === null || !existsSync(transcript)) return models;
  for (const line of readFileSync(transcript, "utf8").split("\n")) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof event !== "object" || event === null) continue;
    for (const value of [event.model, event.message?.model]) {
      if (typeof value === "string" && MODEL_NAME.test(value)) models.add(value);
    }
  }
  return models;
}

/** A usage as the record holds it: the counts, with a count the agent did not report as "not reported", never 0. */
function usageOf(usage) {
  if (usage === null) return "interrupted";
  if (usage === "unknown") return "unknown";
  const or = (value) => (value === null ? "not reported" : value);
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: or(usage.cacheReadTokens),
    cacheWriteTokens: or(usage.cacheWriteTokens),
    costUsd: or(usage.costUsd),
  };
}

/** The sum of the turns' usages. A turn whose usage is not known makes the total not known; so does a missing count. */
function usageTotal(turns) {
  if (turns.length === 0) return "no agent turn";
  if (turns.some((turn) => typeof turn.usage !== "object")) return "unknown";
  const total = {};
  for (const field of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "costUsd"]) {
    const values = turns.map((turn) => turn.usage[field]);
    total[field] = values.some((value) => typeof value !== "number")
      ? "not reported"
      : values.reduce((sum, value) => sum + value, 0);
  }
  if (typeof total.costUsd === "number") total.costUsd = Math.round(total.costUsd * 1e6) / 1e6;
  return total;
}

/** `git diff --numstat <base>...<branch>`: each path with its added and deleted lines, "binary" for a binary file. */
function diffStat(repo, base, branch) {
  const out = git(repo, ["diff", "--numstat", "-z", "--no-renames", `${base}...refs/heads/${branch}`]);
  const files = [];
  for (const entry of out.split("\0")) {
    if (entry === "") continue;
    const [added, deleted, ...rest] = entry.split("\t");
    const path = rest.join("\t");
    files.push({
      path,
      added: added === "-" ? "binary" : Number(added),
      deleted: deleted === "-" ? "binary" : Number(deleted),
    });
  }
  const summary = git(repo, ["diff", "--shortstat", `${base}...refs/heads/${branch}`]).trim();
  return { files, summary: summary === "" ? "no change" : summary };
}

/** The paths of `paths` that git ignores in the checkout, which is at the base: no `.gitignore` the run wrote counts. */
function ignoredAtBase(repo, paths) {
  if (paths.length === 0) return [];
  try {
    const out = execFileSync("git", ["-C", repo, "check-ignore", "--no-index", "-z", "--stdin"], {
      encoding: "utf8",
      input: `${paths.join("\0")}\0`,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return out.split("\0").filter((path) => path !== "");
  } catch (error) {
    // Exit 1: none of the paths is ignored.
    if (error.status === 1) return [];
    throw error;
  }
}

function noLoopFileInDiff(repo, state, files) {
  const paths = files.map((file) => file.path);
  const coverageDir = posix.dirname(state.coverage);
  const ignored = new Set(ignoredAtBase(repo, paths));
  const loopFiles = paths.filter(
    (path) =>
      path === state.coverage ||
      (coverageDir !== "." && path.startsWith(`${coverageDir}/`)) ||
      path === ".git" ||
      path.startsWith(".git/") ||
      ignored.has(path),
  );
  const agentConfigTouched = paths.filter(
    (path) => AGENT_CONFIG_DIRS.some((dir) => path.startsWith(dir)) || AGENT_CONFIG_FILES.includes(path),
  );
  return {
    pass: loopFiles.length === 0,
    detail:
      loopFiles.length === 0
        ? `none of the ${paths.length} changed paths is the coverage report, under .git/ or ignored at the base`
        : `paths written by the loop: ${loopFiles.join(", ")}`,
    agentConfigTouched,
  };
}

function porcelain(dir) {
  return git(dir, ["status", "--porcelain", "--untracked-files=all"]).trim();
}

function worktreeClean(repo, state) {
  const places = [];
  if (!existsSync(state.root)) {
    places.push("the run's worktree is gone");
  } else if (porcelain(state.root) !== "") {
    places.push(`the run's worktree has ${porcelain(state.root).split("\n").length} changed or untracked paths`);
  }
  if (porcelain(repo) !== "")
    places.push(`the checkout has ${porcelain(repo).split("\n").length} changed or untracked paths`);
  return {
    pass: places.length === 0,
    detail:
      places.length === 0 ? "nothing changed or untracked in the run's worktree or the checkout" : places.join("; "),
  };
}

function logMatchesState(state, log) {
  const logSeqs = log.map((step) => step.seq);
  const stateSeqs = state.steps.map((step) => step.seq);
  const pass = logSeqs.length === stateSeqs.length && logSeqs.every((seq, index) => seq === stateSeqs[index]);
  return {
    pass,
    detail: pass
      ? `${logSeqs.length} steps, the same seq values in the same order`
      : `the log has ${logSeqs.length} steps, the state ${stateSeqs.length}, or their seq values differ`,
  };
}

/** The connect() calls of an strace log: those to an internet address, and the count of the others. */
function readConnectLog(path) {
  if (path === undefined || !existsSync(path)) return null;
  let internet = 0;
  let unix = 0;
  let other = 0;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.includes("connect(")) continue;
    if (/sa_family=AF_INET6?\b/.test(line)) internet++;
    else if (line.includes("sa_family=AF_UNIX")) unix++;
    else other++;
  }
  return { internet, unix, other };
}

function noDriverModelRequest(state, log, connects) {
  const kinds = new Set(STEP_KINDS);
  const problems = [];
  const badKind = log.filter((step) => !kinds.has(step.kind));
  if (badKind.length > 0) problems.push(`${badKind.length} logged steps of an unknown kind`);
  const stray = log.filter((step) => !AGENT_KINDS.has(step.kind) && (step.usage !== null || step.transcript !== null));
  if (stray.length > 0) problems.push(`${stray.length} steps that are not agent turns carry a usage or a transcript`);
  const turns = log.filter((step) => AGENT_KINDS.has(step.kind)).length;
  // The test turn is iteration 0, before the build turn's iteration 1: a run has at most one, and the build and fix
  // turns are one per iteration.
  const testTurns = log.filter((step) => step.kind === "test").length;
  if (testTurns > 1) problems.push(`${testTurns} test turns logged, and a run has at most one`);
  if (turns - testTurns !== state.iteration)
    problems.push(`${turns - testTurns} build and fix turns logged, and the state's iteration is ${state.iteration}`);
  let measured;
  if (connects === null) {
    problems.push("the driver's connect() calls were not measured");
    measured = "not measured";
  } else {
    if (connects.internet > 0)
      problems.push(`the driver made ${connects.internet} connect() calls to an internet address`);
    measured = connects;
  }
  return {
    pass: problems.length === 0,
    detail:
      problems.length === 0
        ? `every model request was an agent turn's (${turns}); the driver's own thread made no connect() call to an internet address (${connects.unix} to a local socket); the trace does not follow the processes it starts`
        : problems.join("; "),
    connects: measured,
  };
}

/**
 * How the run's test-first went: the test command by name, and off with why, red with how many tests failed, or not
 * settled when the run stopped before it was. The test turn's commit is left out: it is the run's, not the base's.
 */
function testFirstOf(state, names) {
  const { mode, command, entryTests, result } = state.testFirst;
  const testCommand = command === null ? null : (names[command] ?? `gate ${command + 1}`);
  const outcome =
    result === null
      ? { kind: "not settled" }
      : result.kind === "off"
        ? { kind: "off", why: result.why }
        : { kind: "red", assertion: result.assertion, missing: result.missing };
  return { mode, testCommand, entryTests, result: outcome };
}

/** Which agent turns moved HEAD off the run's history, how many, and the git commands that write they ran, by name. */
function historyRecord(repo, state, log) {
  const turns = historyOf(repo, { base: state.base, steps: state.steps });
  const transcripts = log.filter((step) => AGENT_KINDS.has(step.kind)).map((step) => step.transcript);
  return {
    turns,
    offHistory: turns.filter((turn) => turn.onHistory === false).length,
    gitWrites: gitWritesOf(state.adapter, transcripts),
  };
}

function collect(argv) {
  const options = parseOptions(argv, [
    "repo",
    "repository",
    "task-sha256",
    "out",
    "connect-log",
    "agent-version",
    "runner",
    "workflow-run",
    "loop-commit",
  ]);
  for (const required of ["repo", "repository", "task-sha256", "out"]) {
    if (options[required] === undefined) fail(`collect needs --${required}`);
  }
  const repo = options.repo;
  const { state, log } = readRun(repo);
  const taskSha256 = sha256(state.task);
  if (taskSha256 !== options["task-sha256"].toLowerCase()) {
    fail(`the run's task hashes to ${taskSha256}, not to the --task-sha256 given`);
  }
  const { source, names } = gateNames(repo, state);
  const stepNamesInLog = stepNames(log, state, names);
  const steps = log.map((step, index) => ({
    seq: step.seq,
    kind: step.kind,
    iteration: step.iteration,
    name: stepNamesInLog[index],
    exitCode: step.exitCode,
    timedOut: step.timedOut,
    interrupted: step.interrupted,
    durationMs: step.durationMs,
    startedAt: step.startedAt,
  }));
  const agentTurns = log
    .filter((step) => AGENT_KINDS.has(step.kind))
    .map((step) => ({
      seq: step.seq,
      kind: step.kind,
      iteration: step.iteration,
      durationMs: step.durationMs,
      usage: usageOf(step.usage),
    }));
  const models = new Set();
  for (const step of log.filter((s) => AGENT_KINDS.has(s.kind)))
    for (const model of modelsOf(step.transcript)) models.add(model);
  const last = log.at(-1) ?? null;
  const ended = last === null ? null : Date.parse(last.startedAt) + (last.durationMs ?? 0);
  const sumOf = (kinds) =>
    log.filter((step) => kinds.includes(step.kind)).reduce((sum, step) => sum + (step.durationMs ?? 0), 0);
  const branchExists = (() => {
    try {
      git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${state.branch}`]);
      return true;
    } catch {
      return false;
    }
  })();
  const diff = branchExists ? diffStat(repo, state.base, state.branch) : { files: [], summary: "the branch is gone" };
  const loopCommit =
    options["loop-commit"] ?? git(dirname(fileURLToPath(import.meta.url)), ["rev-parse", "HEAD"]).trim();
  const noLoop = noLoopFileInDiff(repo, state, diff.files);
  const connects = readConnectLog(options["connect-log"]);
  const record = {
    recordVersion: RECORD_VERSION,
    where: {
      runner: options.runner ?? "not given",
      workflowRun: options["workflow-run"] ?? "not given",
      date: new Date().toISOString().slice(0, 10),
    },
    what: {
      loopCommit,
      node: process.version,
      checker: `${checkerName(state)} ${state.checker.version}`,
      adapter: state.adapter,
      agentVersion: options["agent-version"] ?? "not given",
      models: models.size === 0 ? "not reported" : [...models].sort(),
      flags: {
        maxIter: state.cap,
        agentTimeoutMinutes: state.agentTimeoutMs / 60_000,
        setup: state.setup,
        coverage: state.coverage,
        junit: state.junit,
        testFirst: state.testFirst.mode,
        gates: source,
      },
      place: {
        where: state.where,
        unattended: state.unattended,
        hostAccepted: state.hostAccepted,
        ...(state.hostAcceptedAt !== undefined && { hostAcceptedAt: state.hostAcceptedAt }),
      },
    },
    target: {
      repository: options.repository,
      base: state.base,
      taskSha256,
      branch: `pharn-loop/<slug withheld>-${state.id.slice(-6)}`,
    },
    gates: names,
    result: {
      stop: state.stop === null ? "not stopped" : state.stop.stop,
      cause: state.stop === null ? "not stopped" : state.stop.cause,
      lastStep: last === null ? null : { kind: last.kind, iteration: last.iteration, name: stepNamesInLog.at(-1) },
      testFirst: testFirstOf(state, names),
      iterations: state.iteration,
      cap: state.cap,
      squashed: state.squash !== null,
      squash: state.squash,
      wallMs: ended === null ? null : ended - Date.parse(state.startedAt),
      agentMs: sumOf(["test", "build", "fix"]),
      gateMs: sumOf(["entry", "gate", "check", "test-run", "check-tests"]),
      setupMs: sumOf(["setup"]),
      usage: usageTotal(agentTurns),
    },
    steps,
    agentTurns,
    history: historyRecord(repo, state, log),
    diff,
    checks: {
      noLoopFileInDiff: { pass: noLoop.pass, detail: noLoop.detail },
      agentConfigTouched: noLoop.agentConfigTouched,
      worktreeClean: worktreeClean(repo, state),
      logMatchesState: logMatchesState(state, log),
      noDriverModelRequest: noDriverModelRequest(state, log, connects),
    },
  };
  const json = `${JSON.stringify(record, null, 2)}\n`;
  const leaks = state.task
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length >= LEAK_MIN && json.includes(line));
  if (leaks.length > 0 || json.includes(state.branch) || json.includes(state.root)) {
    fail("the record would hold text of the task, the branch name or the worktree path: nothing written", 3);
  }
  writeFileSync(options.out, json);
  process.stdout.write(render([record]));
}

// ---------------------------------------------------------------------------------------------------------------------
// history

/**
 * The state is read as it is, not with the driver's parser, which refuses the state of another version. A squashed run's
 * bundle holds the history of its last commit alone, so a commit a turn moved HEAD off is not in it.
 */
function history(argv) {
  const options = parseOptions(argv, ["repo", "state"]);
  for (const required of ["repo", "state"]) {
    if (options[required] === undefined) fail(`history needs --${required}`);
  }
  const { base, steps } = JSON.parse(readFileSync(options.state, "utf8"));
  const answers = new Map([
    [true, "on the run's history"],
    [false, "off the run's history"],
    [null, "not known: a commit is not recorded, or not kept: off the run's history, or not in the bundle"],
  ]);
  for (const turn of historyOf(options.repo, { base, steps })) {
    const after = turn.afterTurn ? "after an earlier turn" : "the first to commit";
    process.stdout.write(`${turn.kind} (iteration ${turn.iteration}), ${after}: ${answers.get(turn.onHistory)}\n`);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// render

const seconds = (ms) => (typeof ms === "number" ? `${(ms / 1000).toFixed(1)} s` : "unknown");
const minutes = (ms) =>
  typeof ms !== "number" ? "unknown" : ms < 60_000 ? seconds(ms) : `${(ms / 60_000).toFixed(1)} min`;

function tokens(usage) {
  if (typeof usage === "string") return usage;
  const cost = typeof usage.costUsd === "number" ? `$${usage.costUsd.toFixed(4)}` : usage.costUsd;
  return `in ${usage.inputTokens}, out ${usage.outputTokens}, cache read ${usage.cacheReadTokens}, cache write ${usage.cacheWriteTokens}, cost ${cost}`;
}

function table(header, rows) {
  const line = (cells) => `| ${cells.join(" | ")} |`;
  return [line(header), line(header.map(() => "---")), ...rows.map(line)].join("\n");
}

function same(records, pick) {
  const values = new Set(records.map(pick));
  return values.size === 1 ? `equal across the runs: ${[...values][0]}` : `NOT equal: ${[...values].join(", ")}`;
}

function junitCell(junit) {
  if (junit === undefined) return "not recorded";
  return junit.length === 0 ? "none" : junit.map((path) => `\`${path}\``).join(", ");
}

function placeCell(place) {
  if (place === undefined) return "not recorded";
  const accepted =
    place.hostAcceptedAt === undefined
      ? "with --accept-host-execution"
      : `for this repository on ${place.hostAcceptedAt}`;
  const where =
    place.where === "local" && place.hostAccepted ? `local (host execution accepted ${accepted})` : place.where;
  return `${where}, ${place.unattended ? "unattended" : "attended"}`;
}

function testFirstCell(testFirst) {
  if (testFirst === undefined) return "not recorded";
  const { result, testCommand, entryTests } = testFirst;
  const command = testCommand === null ? "no test command" : `${testCommand}, ${entryTests} tests on the base`;
  if (result.kind === "off") return `off (${result.why}); ${command}`;
  if (result.kind === "red") return `red: ${result.assertion} on an assertion, ${result.missing} missing; ${command}`;
  return `${result.kind}; ${command}`;
}

function historyCell(history) {
  if (history === undefined) return "not recorded";
  const { turns, offHistory } = history;
  const after = turns.filter((turn) => turn.afterTurn).length;
  const unknown = turns.filter((turn) => turn.onHistory === null).length;
  return `${offHistory} of ${turns.length} (${after} after an earlier turn${unknown === 0 ? "" : `, ${unknown} not known`})`;
}

function gitWritesCell(history) {
  if (history === undefined) return "not recorded";
  if (typeof history.gitWrites === "string") return history.gitWrites;
  const counts = Object.entries(history.gitWrites).map(([name, count]) => `${name} ${count}`);
  return counts.length === 0 ? "none" : counts.join(", ");
}

export function render(records) {
  const out = [];
  const label = (record) => record.what.adapter;
  out.push(`### Base and task\n`);
  out.push(`- Repository: ${[...new Set(records.map((r) => r.target.repository))].join(", ")}`);
  out.push(`- Base: ${same(records, (r) => r.target.base)}`);
  out.push(`- Task sha256: ${same(records, (r) => r.target.taskSha256)}\n`);
  out.push(`### What ran\n`);
  out.push(
    table(
      ["", ...records.map(label)],
      [
        ["Workflow run", ...records.map((r) => r.where.workflowRun)],
        ["Runner", ...records.map((r) => r.where.runner)],
        ["pharn-loop commit", ...records.map((r) => r.what.loopCommit)],
        ["Node", ...records.map((r) => r.what.node)],
        ["Checker", ...records.map((r) => r.what.checker)],
        ["Agent version", ...records.map((r) => r.what.agentVersion)],
        [
          "Models reported",
          ...records.map((r) => (Array.isArray(r.what.models) ? r.what.models.join(", ") : r.what.models)),
        ],
        ["--max-iter", ...records.map((r) => String(r.what.flags.maxIter))],
        ["--agent-timeout", ...records.map((r) => `${r.what.flags.agentTimeoutMinutes} min`)],
        ["--setup", ...records.map((r) => (r.what.flags.setup === null ? "none" : `\`${r.what.flags.setup}\``))],
        ["--coverage", ...records.map((r) => `\`${r.what.flags.coverage}\``)],
        ["--junit", ...records.map((r) => junitCell(r.what.flags.junit))],
        ["--test-first", ...records.map((r) => r.what.flags.testFirst ?? "not recorded")],
        ["Place", ...records.map((r) => placeCell(r.what.place))],
        ["Gates", ...records.map((r) => `${r.gates.join(", ")} (${r.what.flags.gates})`)],
        ["Branch", ...records.map((r) => `\`${r.target.branch}\``)],
      ],
    ),
  );
  out.push(`\n### Result\n`);
  out.push(
    table(
      ["", ...records.map(label)],
      [
        ["Stop (cause)", ...records.map((r) => `${r.result.stop} (${r.result.cause})`)],
        [
          "Last step",
          ...records.map((r) =>
            r.result.lastStep === null
              ? "none"
              : `${r.result.lastStep.name}, ${r.result.lastStep.kind} of iteration ${r.result.lastStep.iteration}`,
          ),
        ],
        ["Test-first", ...records.map((r) => testFirstCell(r.result.testFirst))],
        ["Iterations", ...records.map((r) => `${r.result.iterations} of ${r.result.cap}`)],
        ["Wall time", ...records.map((r) => minutes(r.result.wallMs))],
        ["Setup time", ...records.map((r) => minutes(r.result.setupMs))],
        ["Agent time", ...records.map((r) => minutes(r.result.agentMs))],
        ["Gate time", ...records.map((r) => minutes(r.result.gateMs))],
        ["Usage", ...records.map((r) => tokens(r.result.usage))],
        ["Turns off the run's history (E19)", ...records.map((r) => historyCell(r.history))],
        ["Git commands that write, in agent turns", ...records.map((r) => gitWritesCell(r.history))],
        ["Squashed", ...records.map((r) => (r.result.squashed ? `yes, ${r.result.squash}` : "no"))],
      ],
    ),
  );
  for (const record of records) {
    out.push(`\n### ${label(record)}: steps\n`);
    out.push(
      table(
        ["seq", "kind", "iteration", "step", "exit", "time"],
        record.steps.map((step) => [
          String(step.seq),
          step.kind,
          String(step.iteration),
          step.name,
          step.interrupted ? "interrupted" : step.timedOut ? "timed out" : String(step.exitCode),
          seconds(step.durationMs),
        ]),
      ),
    );
    if (record.agentTurns.length > 0) {
      out.push(`\n### ${label(record)}: usage per agent turn\n`);
      out.push(
        table(
          ["seq", "kind", "iteration", "time", "usage"],
          record.agentTurns.map((turn) => [
            String(turn.seq),
            turn.kind,
            String(turn.iteration),
            minutes(turn.durationMs),
            tokens(turn.usage),
          ]),
        ),
      );
    }
    out.push(`\n### ${label(record)}: \`git diff --stat <base>...<branch>\`\n`);
    out.push("```");
    for (const file of record.diff.files) out.push(`${file.path} | +${file.added} -${file.deleted}`);
    out.push(record.diff.summary);
    out.push("```");
    out.push(`\n### ${label(record)}: checks\n`);
    const checks = record.checks;
    out.push(
      table(
        ["check", "result", "detail"],
        ["noLoopFileInDiff", "worktreeClean", "logMatchesState", "noDriverModelRequest"].map((name) => [
          name,
          checks[name].pass ? "pass" : "FAIL",
          checks[name].detail,
        ]),
      ),
    );
    out.push(
      `\nAgent configuration changed by the run: ${checks.agentConfigTouched.length === 0 ? "none" : checks.agentConfigTouched.join(", ")}`,
    );
  }
  return `${out.join("\n")}\n`;
}

// ---------------------------------------------------------------------------------------------------------------------

const [mode, ...rest] = process.argv.slice(2);
if (mode === "collect") {
  collect(rest);
} else if (mode === "history") {
  history(rest);
} else if (mode === "render") {
  if (rest.length === 0) fail("render needs one or more record files");
  process.stdout.write(render(rest.map((path) => JSON.parse(readFileSync(path, "utf8")))));
} else {
  fail("usage: real-run.mjs collect <options> | render <record.json>... | history --repo <clone> --state <state.json>");
}
