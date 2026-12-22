// What a run's agent turns did to the run's own commits: which turns left a commit that does not descend from the one
// the step before them left, the stop E19 of src/driver/machine.ts, and which git commands that write their transcripts
// show. real-run.mjs puts both in a real run's record, and commit-rewrites.mjs counts with them (CORE-1365). Run
// `pnpm build` first: git is asked through the same helper as the check asks it.
import { existsSync, readFileSync } from "node:fs";
import { AGENT_TURNS } from "../dist/driver/state.js";
import { isAncestor } from "../dist/gate/git-read.js";

/**
 * For each agent turn of `steps`, whether its commit descends from the commit the step before it left, or from `base`
 * when it is the first step, as the driver asks it (`headBefore` in src/driver/driver.ts): true, false, or null when
 * either commit is not recorded, `repo` does not hold it or git cannot say. `afterTurn` is true when an earlier agent
 * turn had left a commit of its own: only then could the turn rewrite one of the run's own commits, not just the base.
 */
export function historyOf(repo, { base, steps }) {
  const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" };
  const turns = [];
  let committed = false;
  for (const [index, step] of steps.entries()) {
    if (!AGENT_TURNS.has(step.kind)) continue;
    const from = index === 0 ? base : steps[index - 1].commit;
    const known = typeof from === "string" && typeof step.commit === "string";
    turns.push({
      seq: step.seq,
      kind: step.kind,
      iteration: step.iteration,
      afterTurn: committed,
      onHistory: known ? isAncestor(repo, env, from, step.commit) : null,
    });
    if (typeof step.commit === "string" && step.commit !== base) committed = true;
  }
  return turns;
}

/** The git commands counted: those that can write a commit, a ref, the index or the work tree. `--amend` is its own. */
const WRITES = new Set([
  "commit",
  "reset",
  "rebase",
  "checkout",
  "switch",
  "stash",
  "update-ref",
  "merge",
  "cherry-pick",
  "revert",
]);

/** git's own options that take the next word as their value. */
const WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"]);

/**
 * The simple commands of a shell command line, each as its words. Quotes and backslashes are read, so a separator in a
 * commit message splits nothing. It is no shell: a here-document outside quotes is read as commands, and a command
 * substitution in double quotes is not looked into. That is enough for a count that decides nothing.
 */
function simpleCommands(line) {
  const commands = [];
  let words = [];
  let word = null;
  let quote = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (quote !== null) {
      if (char === quote) quote = null;
      else if (char === "\\" && quote === '"' && index + 1 < line.length) word += line[++index];
      else word += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      word ??= "";
    } else if (char === "\\" && index + 1 < line.length) {
      const next = line[++index];
      if (next !== "\n") word = (word ?? "") + next;
    } else if (";&|()`\n".includes(char)) endCommand();
    else if (/\s/.test(char)) endWord();
    else word = (word ?? "") + char;
  }
  endCommand();
  return commands;
}

/** The git command of `words`: its name in the count, or null when it is not git or not one that is counted. */
function writeOf(words) {
  let at = 0;
  while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[at] ?? "")) at++;
  const program = words[at] ?? "";
  if (program !== "git" && !program.endsWith("/git")) return null;
  at++;
  while (words[at]?.startsWith("-")) at += WITH_VALUE.has(words[at]) ? 2 : 1;
  const name = words[at];
  if (!WRITES.has(name)) return null;
  return name === "commit" && words.slice(at + 1).includes("--amend") ? "amend" : name;
}

/** The content blocks of a Claude Code transcript (stream-json, one event per line), of its assistant messages. */
function assistantBlocks(text) {
  const blocks = [];
  for (const line of text.split("\n")) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event?.type === "assistant" && Array.isArray(event.message?.content)) blocks.push(...event.message.content);
  }
  return blocks;
}

/** What the agent wrote in a Claude Code transcript, its messages in order, without its tool calls. */
export function saidIn(text) {
  return assistantBlocks(text)
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text);
}

/** The git commands that write in the Bash calls of a Claude Code transcript, in order: each one's name and its text. */
export function gitCommandsIn(text) {
  return assistantBlocks(text)
    .filter((block) => block?.type === "tool_use" && block.name === "Bash" && typeof block.input?.command === "string")
    .flatMap((block) => simpleCommands(block.input.command))
    .flatMap((words) => {
      const name = writeOf(words);
      return name === null ? [] : [{ name, text: words.join(" ") }];
    });
}

/**
 * How many times the agent turns' transcripts at `paths` show each git command that writes, by its name alone: a record
 * of a private target can hold it. A command shown did not have to work. "not read" for an adapter other than Claude
 * Code: Codex cannot write the git directory from its sandbox, and a command template has no known transcript.
 */
export function gitWritesOf(adapter, paths) {
  if (adapter !== "claude-code") return "not read";
  const counts = {};
  for (const path of paths) {
    if (path === null || !existsSync(path)) continue;
    for (const { name } of gitCommandsIn(readFileSync(path, "utf8"))) counts[name] = (counts[name] ?? 0) + 1;
  }
  return counts;
}
