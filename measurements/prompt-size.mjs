// Measures the size of the prompt templates' own words (src/driver/prompt.ts): everything in a prompt but the text given
// from outside, counted as test/unit/prompt.test.ts counts it. Run `pnpm build`, then `node measurements/prompt-size.mjs`.
// It prints the table of prompt-size.md.
import { buildPrompt, fixPrompt, MAX_GATES, promptFor } from "../dist/driver/prompt.js";
import { MAX_AGENT_TIMEOUT_MS } from "../dist/driver/state.js";

const TASK = "T";
const CHECK =
  "pharn-ci@0.13.0 check --base 0123456789abcdef0123456789abcdef01234567 --format json --coverage coverage/lcov.info";
const FEW = ["pnpm lint", "pnpm test:coverage"];
const MOST = Array.from({ length: MAX_GATES }, (_, index) => `gate ${index}`);
const CRITERIA = Array.from({ length: 10 }, (_, index) => `criterion ${index} holds`);
const FIXES = `{"kind":"add-test","hint":"Add tests."}\n`;

/** The bytes of `prompt` that are the template's own: all but the task, each command where it is named, each text once. */
function ownBytes(prompt, commands, texts = []) {
  let given = Buffer.byteLength(TASK);
  for (const command of new Set([...commands, CHECK])) {
    const quoted = JSON.stringify(command);
    const places = prompt.split(quoted).length - 1;
    if (places === 0) throw new Error(`${quoted} is not in the prompt`);
    given += places * Buffer.byteLength(quoted);
  }
  for (const text of texts) {
    if (!prompt.includes(text)) throw new Error(`${JSON.stringify(text)} is not in the prompt`);
    given += Buffer.byteLength(text);
  }
  return Buffer.byteLength(prompt) - given;
}

function facts(gates, criteria, iteration, cap, timeoutMs) {
  return { task: TASK, criteria, gates, check: CHECK, iteration, cap, timeoutMs };
}

/** The state of the fix turn of iteration 100 of 100, with the longest time limit, after `steps`. */
function lastFix(steps) {
  return {
    task: TASK,
    gates: MOST,
    checker: { version: "0.13.0", command: CHECK },
    coverage: "coverage/lcov.info",
    phase: "fix",
    iteration: 100,
    cap: 100,
    agentTimeoutMs: MAX_AGENT_TIMEOUT_MS,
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
const typical = facts(FEW, [], 1, 3, 3_600_000);
const longest = facts(MOST, CRITERIA, 100, 100, MAX_AGENT_TIMEOUT_MS);
const red = `The gate is red after iteration 1. These commands failed:\n- ${JSON.stringify(FEW[0])} exited 1\n`;
const allRed = MOST.map((command, index) => step(index + 3, "gate", command, {}));
const allKilled = MOST.map((command, index) => step(index + 3, "gate", command, { exitCode: 143, timedOut: true }));
const greenThenCheck = [
  ...MOST.map((command, index) => step(index + 3, "gate", command, { exitCode: 0 })),
  step(MAX_GATES + 3, "check", CHECK, { exitCode: 1, fixes: "/f" }),
];
const withFixes = { ...NOTHING, fixes: () => ({ text: FIXES, cut: true }) };

const rows = [
  ["Build, 2 gate commands", ownBytes(buildPrompt(typical), FEW)],
  ["Fix, 2 gate commands, 1 red", ownBytes(fixPrompt({ ...typical, iteration: 2 }, red), FEW)],
  ["Build, 16 gate commands, 10 criteria, longest limits", ownBytes(buildPrompt(longest), MOST, CRITERIA)],
  ["Fix, the same, no red result", ownBytes(fixPrompt(longest, ""), MOST, CRITERIA)],
  ["Fix, 16 gate commands, all exited 255", ownBytes(promptFor(lastFix(allRed), NOTHING), MOST)],
  ["Fix, 16 gate commands, all timed out", ownBytes(promptFor(lastFix(allKilled), NOTHING), MOST)],
  ["Fix, 16 green, red check, fix list cut", ownBytes(promptFor(lastFix(greenThenCheck), withFixes), MOST, [FIXES])],
];
console.log("| Prompt | Own bytes |");
console.log("| --- | ---: |");
for (const [name, bytes] of rows) console.log(`| ${name} | ${bytes} |`);
