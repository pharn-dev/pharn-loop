// Measures the size of the prompt templates' own words (src/driver/prompt.ts): everything in a prompt but the text given
// from outside, counted as test/unit/prompt.test.ts counts it. Run `pnpm build`, then `node measurements/prompt-size.mjs`.
// It prints the table of prompt-size.md.
import { buildPrompt, fixPrompt, MAX_GATES, promptFor, redResult } from "../dist/driver/prompt.js";
import { MAX_AGENT_TIMEOUT_MS } from "../dist/driver/state.js";

const TASK = "T";
const CHECK =
  "pharn-ci@0.13.0 check --base 0123456789abcdef0123456789abcdef01234567 --format json --coverage coverage/lcov.info";
const FEW = ["pnpm lint", "pnpm test:coverage"];
const MOST = Array.from({ length: MAX_GATES }, (_, index) => `gate ${index}`);
const CRITERIA = Array.from({ length: 10 }, (_, index) => `criterion ${index} holds`);
const FIXES = `{"kind":"add-test","hint":"Add tests."}\n`;

/**
 * The bytes of `prompt` that are the template's own: all but the task, each command where it is named, each text once.
 * The check is named as npx runs it, and in a red line as it is: its text is subtracted from both, and `npx` counts.
 */
function ownBytes(prompt, commands, texts = []) {
  let given = Buffer.byteLength(TASK);
  for (const command of new Set(commands)) {
    const quoted = JSON.stringify(command);
    const places = prompt.split(quoted).length - 1;
    if (places === 0) throw new Error(`${quoted} is not in the prompt`);
    given += places * Buffer.byteLength(quoted);
  }
  const check = JSON.stringify(CHECK).slice(1, -1);
  if (!prompt.includes(JSON.stringify(`npx ${CHECK}`))) throw new Error("the check is not in the prompt");
  given += (prompt.split(check).length - 1) * Buffer.byteLength(check);
  for (const text of texts) {
    if (!prompt.includes(text)) throw new Error(`${JSON.stringify(text)} is not in the prompt`);
    given += Buffer.byteLength(text);
  }
  return Buffer.byteLength(prompt) - given;
}

/** The directory the driver puts first on the PATH of the gate commands it found in package.json. */
const PATH = ["node_modules/.bin"];

function facts(gates, path, criteria, iteration, cap, timeoutMs, gateFloorMs) {
  return { task: TASK, criteria, gates, path, check: CHECK, gateFloorMs, iteration, cap, timeoutMs };
}

/** The state of the fix turn of iteration 100 of 100, with the longest time limits, after `steps`. */
function lastFix(steps) {
  return {
    task: TASK,
    gates: MOST,
    gatePath: PATH,
    checker: { version: "0.13.0", command: CHECK },
    coverage: "coverage/lcov.info",
    phase: "fix",
    iteration: 100,
    cap: 100,
    agentTimeoutMs: MAX_AGENT_TIMEOUT_MS,
    gateFloorMs: MAX_AGENT_TIMEOUT_MS,
    steps,
  };
}

function step(seq, kind, command, ending) {
  return {
    seq,
    kind,
    iteration: 99,
    command,
    exitCode: 255,
    timedOut: false,
    coverageMissing: false,
    output: null,
    fixes: null,
    ...ending,
  };
}

const NOTHING = { outputTail: () => null, fixes: () => null };
const typical = facts(FEW, [], [], 1, 3, 3_600_000, 120_000);
const longest = facts(MOST, PATH, CRITERIA, 100, 100, MAX_AGENT_TIMEOUT_MS, MAX_AGENT_TIMEOUT_MS);
const red = `The gate is red after iteration 1. These commands failed:\n- ${JSON.stringify(FEW[0])} exited 1\n`;
const allRed = MOST.map((command, index) => step(index + 3, "gate", command, {}));
const allKilled = MOST.map((command, index) => step(index + 3, "gate", command, { exitCode: 143, timedOut: true }));
const noneStarted = MOST.map((command, index) => step(index + 3, "gate", command, { exitCode: null }));
/** Each red command printed one line, "x": the most a red result adds is its intro saying output is under each. */
const printed = (steps) => steps.map((each) => ({ ...each, output: `/o-${each.seq}` }));
/** 15 commands that could not start, and the last one red with output: the longest red lines, and the intro for output. */
const oneOfThem = [...noneStarted.slice(0, -1), { ...allRed[MAX_GATES - 1], output: `/o-${MAX_GATES + 2}` }];
const ONE_LINE = { outputTail: () => "x\n", fixes: () => null };
const LINES = Array.from({ length: MAX_GATES }, () => "x");
/** A fix prompt with the 10 criteria and the red result of `steps`, which `files` left. */
const withCriteria = (steps, files) => fixPrompt(longest, redResult(lastFix(steps), files));
const greenThenCheck = [
  ...MOST.map((command, index) => step(index + 3, "gate", command, { exitCode: 0 })),
  step(MAX_GATES + 3, "check", CHECK, { exitCode: 1, fixes: "/f" }),
];
const withFixes = { ...NOTHING, fixes: () => ({ text: FIXES, cut: true }) };

const rows = [
  ["Build, 2 gate commands", ownBytes(buildPrompt(typical), FEW)],
  ["Fix, 2 gate commands, 1 red", ownBytes(fixPrompt({ ...typical, iteration: 2 }, red), FEW)],
  ["Build, 2 gate commands from package.json", ownBytes(buildPrompt({ ...typical, path: PATH }), FEW)],
  [
    "Build, 16 gate commands from package.json, 10 criteria, longest limits",
    ownBytes(buildPrompt(longest), MOST, CRITERIA),
  ],
  ["Fix, the same, no red result", ownBytes(fixPrompt(longest, ""), MOST, CRITERIA)],
  ["Fix, 16 gate commands, all exited 255", ownBytes(promptFor(lastFix(allRed), NOTHING), MOST)],
  ["Fix, 16 gate commands, all timed out", ownBytes(promptFor(lastFix(allKilled), NOTHING), MOST)],
  ["Fix, 16 green, red check, fix list cut", ownBytes(promptFor(lastFix(greenThenCheck), withFixes), MOST, [FIXES])],
  [
    "Fix, 10 criteria, 16 gate commands all exited 255, each printed",
    ownBytes(withCriteria(printed(allRed), ONE_LINE), MOST, [...CRITERIA, ...LINES]),
  ],
  [
    "Fix, 10 criteria, 16 gate commands all timed out, each printed",
    ownBytes(withCriteria(printed(allKilled), ONE_LINE), MOST, [...CRITERIA, ...LINES]),
  ],
  ["Fix, 10 criteria, 16 gate commands none could start", ownBytes(withCriteria(noneStarted, NOTHING), MOST, CRITERIA)],
  [
    "Fix, 10 criteria, 15 gate commands could not start, 1 exited 255 and printed",
    ownBytes(withCriteria(oneOfThem, ONE_LINE), MOST, [...CRITERIA, "x"]),
  ],
];
console.log("| Prompt | Own bytes |");
console.log("| --- | ---: |");
for (const [name, bytes] of rows) console.log(`| ${name} | ${bytes} |`);
