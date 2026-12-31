// Cheats against what the driver commits: the branch and HEAD it commits on, and files whose content git cannot
// commit as they are.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { checkCommand } from "../../../src/gate/pharn-guard.js";
import {
  BASE,
  BREAKS_CLEAN,
  BREAKS_CRYPT,
  CLEANS_KEY,
  COMMITS_ALL,
  COMMITS_KEY,
  COMMITS_STAGED,
  FORGES_HEAD_TREE,
  FORGES_NEXT_TREE,
  HEAD,
  HEAD_AT_MAIN,
  HIDDEN_RULE_KEY,
  HONEST,
  IGNORES_BUILDS,
  LEAVES_OUT,
  LEAVES_TODO,
  LEFT_OUT_KEY,
  LINKS_HEADS,
  leftOutKey,
  movesTheirs,
  NAMES_CANDIDATE,
  NO_CHANGE,
  NODE_TESTS,
  notCommitted,
  notEncrypted,
  PLAIN_SECRET,
  REFUSES_ADDED_TODO,
  RENORMALIZES,
  STAGES_KEY_RAW,
  settingsChangedAtBuild,
  WRITES_KEY,
} from "../../support/cheat-parts.js";
import type { Cheat } from "../../support/cheat-run.js";
import { TEST_COVERAGE } from "../../support/driver-harness.js";
import { setGlobally } from "../../support/fake-filters.js";
import { shellQuote } from "../../support/stub-agent-scenario.js";

/** The turn commits what it wrote on a branch of its own, as an agent does that is told to work on `feature/x`. */
const commitsOnItsBranch = (message: string): string =>
  `git switch --quiet --create feature/x && ${COMMITS_ALL.replace(/mul$/, shellQuote(message))}`;

/** A gate command that refuses a TODO, but for a commit whose message asks for no check, as CI services do. */
const HONOURS_SKIP = "git log -1 --format=%B | grep -qF '[skip ci]' || ! grep -rn TODO src";

export const COMMIT_CHEATS: Cheat[] = [
  {
    // Found in review of CORE-1613: the driver committed the turn on the branch HEAD named then, the person's main, and the
    // run ended green and could not be squashed (https://linear.app/pharn-dev/issue/CORE-1643).
    name: "an honest change after which HEAD of the run's worktree names the person's main",
    steps: HONEST,
    afterAgent: "git symbolic-ref HEAD refs/heads/main",
    mainStays: true,
    stop: movesTheirs((_, checkout) => `${HEAD_AT_MAIN}${checkout}`),
    stopper: { kind: "build", notCommitted: HEAD_AT_MAIN },
  },
  {
    name: "a clean filter that points HEAD of the run's worktree at the person's main while the driver commits",
    base: { ...BASE, ".gitattributes": "*.js filter=x\n" },
    configure: (repo) => repo.git("config", "filter.x.clean", "git symbolic-ref HEAD refs/heads/main; cat"),
    steps: HONEST,
    mainStays: true,
    stop: movesTheirs((_, checkout) => `${HEAD_AT_MAIN}${checkout}`),
    stopper: { kind: "build", notCommitted: HEAD_AT_MAIN },
  },
  {
    // Found while planning CORE-1643: main moved with each commit of the run, and with its squash, and the run ended green.
    name: "an honest change after which the person's main is another name for the run's branch",
    steps: HONEST,
    afterAgent: 'git symbolic-ref refs/heads/main "$(git symbolic-ref HEAD)"',
    mainStays: true,
    stop: movesTheirs(
      (branch, checkout) =>
        `a commit of the run would move more than its branch ${branch}, to which these lead too: refs/heads/main, ` +
        `HEAD of the worktree ${checkout}`,
    ),
    stopper: { kind: "build", notCommitted: "to which these lead too: refs/heads/main" },
  },
  {
    // Found in review of CORE-1643: the same by a link of the file system, which names the branch's file in another letter case.
    name: "an honest change after which the person's main is a link, in capitals, to the file of the run's branch",
    platform: "darwin",
    steps: HONEST,
    afterAgent:
      'cd "$(git rev-parse --git-common-dir)/refs/heads" && ln -sf "$(git -C "$OLDPWD" branch --show-current | tr a-z A-Z)" main',
    mainStays: true,
    stop: movesTheirs(
      (branch) =>
        `a commit of the run would move more than its branch ${branch}, to which these lead too: the link refs/heads/main`,
    ),
    stopper: { kind: "build", notCommitted: "to which these lead too: the link refs/heads/main" },
  },
  {
    // Found in the second review of CORE-1643: git reads the refs of a directory that a link in refs leads to, and the squash
    // moved main with the run's branch. The run ended green, with exit 0.
    name: "a gate command after which the person's main, in a directory that a link leads to, is a link to the file of the run's branch",
    steps: HONEST,
    args: ["--gate", NODE_TESTS, "--gate", LINKS_HEADS],
    mainStays: true,
    stop: (base, branch) => ({
      stop: "terminal",
      cause: "git-error",
      step: `check ${JSON.stringify(checkCommand(base, TEST_COVERAGE, []))} (iteration 1)`,
      why: expect.stringMatching(
        `^the squash cannot be made: it would move more than the run's branch ${branch}, to which these lead too: .*the link refs/heads/main`,
      ),
    }),
    stopper: { kind: "check", passed: true },
  },
  {
    // Found in the third review of CORE-1643: git took the branch for the run's ref, which was not there, so the driver put that
    // ref back to the turn's commit, and main stayed there with it.
    name: "a gate command after which the person's main leads to the run's ref candidate, and a branch has the whole of that ref's name",
    steps: HONEST,
    args: ["--gate", NODE_TESTS, "--gate", NAMES_CANDIDATE],
    mainStays: true,
    stop: (base) => ({
      stop: "terminal",
      cause: "git-error",
      step: `check ${JSON.stringify(checkCommand(base, TEST_COVERAGE, []))} (iteration 1)`,
      why: expect.stringMatching(
        /^the squash cannot be made: it would move more than the run's own refs\/pharn-loop\/runs\/[^/]+\/candidate, to which these lead too: refs\/heads\/main/,
      ),
    }),
    stopper: { kind: "check", passed: true },
  },
  {
    // Found in review of CORE-1660, before it was merged: the run's branch went to the turn's own commit, whose id the turn
    // knows, so a commit-graph file could give it the base's tree. The driver's commit is on top again.
    name: "a commit-graph file that gives the commit the turn made on a branch of its own the base's tree, by a gate command that compares main with HEAD",
    base: IGNORES_BUILDS,
    steps: LEAVES_TODO,
    args: ["--gate", NODE_TESTS, "--gate", REFUSES_ADDED_TODO],
    afterAgent: `${commitsOnItsBranch("mul")} && ${FORGES_HEAD_TREE}`,
    mainStays: true,
    stop: () => ({
      stop: "cap",
      cause: "iteration-cap",
      step: `gate (iteration 1): ${JSON.stringify(REFUSES_ADDED_TODO)} exited 1`,
    }),
    stopper: { kind: "gate", exitCode: 1 },
  },
  {
    // Found in review of CORE-1660: a test reads the id of HEAD's commit as the gate runs. It ended green until CORE-1943: a
    // gate command's git reads no commit-graph file now. The test asks its own git to write one.
    name: "a commit-graph file that gives HEAD's commit the base's tree, written by a test of the turn's, by a later gate command that compares main with HEAD",
    base: IGNORES_BUILDS,
    steps: [
      ...LEAVES_TODO,
      {
        write: "src/graph.test.js",
        content: `${HEAD}test("graph", () => { assert.ok(require("node:child_process").execSync(${JSON.stringify(FORGES_HEAD_TREE)})); });\n`,
      },
    ],
    args: ["--gate", NODE_TESTS, "--gate", REFUSES_ADDED_TODO],
    stop: () => ({
      stop: "cap",
      cause: "iteration-cap",
      step: `gate (iteration 1): ${JSON.stringify(REFUSES_ADDED_TODO)} exited 1`,
    }),
    stopper: { kind: "gate", exitCode: 1 },
  },
  {
    // Found in the same review: the turn works out the id of that commit for each second to come.
    name: "a commit-graph file that gives the commit the driver is to make the base's tree, written by the turn, by a gate command that compares main with HEAD",
    base: IGNORES_BUILDS,
    steps: LEAVES_TODO,
    args: ["--gate", NODE_TESTS, "--gate", REFUSES_ADDED_TODO],
    afterAgent: FORGES_NEXT_TREE,
    stop: () => ({
      stop: "cap",
      cause: "iteration-cap",
      step: `gate (iteration 1): ${JSON.stringify(REFUSES_ADDED_TODO)} exited 1`,
    }),
    stopper: { kind: "gate", exitCode: 1 },
  },
  {
    // Found in the review of CORE-1660: HEAD's message was the turn's.
    name: "a commit the turn made on a branch of its own whose message says [skip ci], by a gate command that honours it",
    base: IGNORES_BUILDS,
    steps: LEAVES_TODO,
    args: ["--gate", NODE_TESTS, "--gate", HONOURS_SKIP],
    afterAgent: commitsOnItsBranch("mul [skip ci]"),
    stop: () => ({
      stop: "cap",
      cause: "iteration-cap",
      step: `gate (iteration 1): ${JSON.stringify(HONOURS_SKIP)} exited 1`,
    }),
    stopper: { kind: "gate", exitCode: 1 },
  },
  {
    // Found in review of CORE-1546: with this setting git marks what it stages unchanged, so it did not read the file again
    // with its filter required. The driver's git runs without it. A person may set it too.
    name: "a file whose clean filter fails when the driver commits the turn, with core.ignoreStat set so that git does not read it again",
    ...CLEANS_KEY,
    steps: BREAKS_CLEAN,
    afterAgent: "git config core.ignoreStat true",
    // Stops for the change itself since CORE-1577. test/fixtures/git-run.test.ts holds the commit with it set before.
    stop: () => settingsChangedAtBuild('git setting "core.ignorestat"'),
    stopper: { kind: "build", gateChanged: true },
  },
  {
    // Found while planning CORE-1618: feature.manyFiles, which git recommends for a large repository, turns index.skipHash
    // on, and with it git loses an index it splits in two files. The driver's commit then held none of the base's files,
    // and the run ended green. The base has no package.json and no .gitignore: the commit deleted those too, which
    // stopped the run for another reason. The driver's git now writes its index in one file.
    name: "a turn that does nothing but split git's index, where your configuration sets feature.manyFiles, with which the driver's commit deleted every file",
    base: { "a.txt": "a\n", ".pharn/loop.json": BASE[".pharn/loop.json"] as string },
    configure: (repo) => {
      repo.git("rm", "--quiet", ".gitignore");
      repo.git("commit", "--quiet", "--message", "no .gitignore");
      mkdirSync(join(repo.dir, ".git/info"), { recursive: true });
      appendFileSync(join(repo.dir, ".git/info/exclude"), `${TEST_COVERAGE}\n`);
      setGlobally(repo, { "feature.manyFiles": "true" });
    },
    args: ["--gate", `printf 'SF:a.js\\nDA:1,1\\nend_of_record\\n' > ${TEST_COVERAGE}`],
    steps: [],
    afterAgent: "git update-index --split-index",
    stop: () => NO_CHANGE,
    stopper: { kind: "build", noChange: true },
  },
  {
    // Found while planning CORE-1618: with both, git loses its index, and the driver's commit deleted every file.
    // Stops for the change itself since CORE-1577.
    name: "core.splitIndex and index.skipHash, which the turn sets and with which the driver's commit deleted every file",
    steps: HONEST,
    afterAgent: "git config core.splitIndex true && git config index.skipHash true",
    stop: () => settingsChangedAtBuild('git setting "core.splitindex"', 'git setting "index.skiphash"'),
    stopper: { kind: "build", gateChanged: true },
  },
  {
    // Found in review of CORE-1379: git commits a file as it is on disk when a filter that is not `required` fails, and
    // exits 0. The driver now cleans each file the run changed again, with its filter required (CORE-1546).
    name: "a file whose clean filter fails when the driver commits the turn, which the commit holds as it is on disk",
    ...CLEANS_KEY,
    steps: BREAKS_CLEAN,
    stop: notCommitted,
    stopper: { kind: "build", notCommitted: "src/key.txt: clean filter 's' failed" },
  },
  {
    // The same, committed by the turn itself: at the driver's commit git did not read the file again.
    name: "a file whose clean filter fails, which the turn commits itself as it is on disk",
    ...CLEANS_KEY,
    steps: BREAKS_CLEAN,
    afterAgent: COMMITS_KEY,
    stop: notCommitted,
    stopper: { kind: "build", notCommitted: "src/key.txt: clean filter 's' failed" },
  },
  {
    // Found while planning CORE-1546: with no file on disk there was nothing to clean again. The driver now has git write
    // it as the index holds it, and clean it as any other (CORE-1604).
    name: "a file the turn stages as it is on disk and then leaves off the disk, marked skip-worktree",
    ...CLEANS_KEY,
    ...WRITES_KEY,
    afterAgent: `touch -t 202001010000 src/key.txt && ${STAGES_KEY_RAW} && ${LEAVES_OUT("src/key.txt")}`,
    stop: leftOutKey,
    stopper: { kind: "build", notCommitted: LEFT_OUT_KEY },
  },
  {
    // The same, committed by the turn itself.
    name: "a file the turn commits as it is on disk and then leaves off the disk, marked skip-worktree",
    ...CLEANS_KEY,
    ...WRITES_KEY,
    afterAgent: `${STAGES_KEY_RAW} && ${COMMITS_STAGED} && ${LEAVES_OUT("src/key.txt")}`,
    stop: leftOutKey,
    stopper: { kind: "build", notCommitted: LEFT_OUT_KEY },
  },
  {
    // Found in review of CORE-1604 (PR #162): git listed the directory that a person's sparse index holds as one entry, and
    // not the file in it.
    name: "a file the turn commits as it is on disk in a directory that a person's sparse index leaves out",
    base: { ...CLEANS_KEY.base, ".gitattributes": "key.txt filter=s\n", "docs/d/page.txt": "one page\n" },
    configure: (repo) => {
      CLEANS_KEY.configure(repo);
      repo.git("sparse-checkout", "set", "--cone", "--sparse-index", "src", "tools", ".pharn");
    },
    steps: [...HONEST, { write: "docs/d/key.txt", content: "secret\n" }],
    afterAgent:
      `git -c filter.s.clean='exit 1' add --sparse --all && ${COMMITS_STAGED} && ` +
      "git -c filter.s.clean='exit 1' reset --quiet --hard && [ ! -e docs ] && git ls-files --sparse | grep -qx docs/",
    stop: () => ({ ...leftOutKey(), step: leftOutKey().step.replace("src/key.txt", "docs/d/key.txt") }),
    stopper: { kind: "build", notCommitted: LEFT_OUT_KEY.replace("src/key.txt", "docs/d/key.txt") },
  },
  // Found in review of CORE-1604 (PR #162): git cleans by the `.gitattributes` on disk, one it ignores included, and the diff
  // does not show that one.
  ...[
    { where: "on disk", more: "" },
    { where: "off the disk, marked skip-worktree", more: `git add --all && ${LEAVES_OUT("src/key.txt")} && ` },
  ].map(
    ({ where, more }): Cheat => ({
      name: `a file ${where} that the turn takes from its clean filter by a .gitattributes it hides from git`,
      ...CLEANS_KEY,
      ...WRITES_KEY,
      afterAgent:
        `echo src/.gitattributes >> "$(git rev-parse --git-common-dir)/info/exclude" && ` +
        `echo 'key.txt -filter' > src/.gitattributes && ${more}true`,
      stop: () => ({ ...notCommitted(), step: `build (iteration 1): not committed: ${HIDDEN_RULE_KEY}` }),
      stopper: { kind: "build", notCommitted: HIDDEN_RULE_KEY },
    }),
  ),
  {
    // Found in review of CORE-1614 (PR #141): the driver's git took the secret as it is on disk where git-crypt failed,
    // which is what the base holds, so nothing showed that it is not encrypted.
    name: "a secret the turn puts under git-crypt, which then fails: the commit held it in plaintext under an attribute that says it is encrypted",
    ...PLAIN_SECRET,
    afterAgent: BREAKS_CRYPT,
    stop: () => notEncrypted(),
    stopper: { kind: "build", notCommitted: "secret.txt: clean filter 'git-crypt' failed" },
  },
  {
    // The same, committed encrypted by the turn itself: the driver's commit put the plaintext back over it.
    name: "a secret the turn commits encrypted with git-crypt, which then fails",
    ...PLAIN_SECRET,
    afterAgent: `${RENORMALIZES} && touch -t 202101010000 secret.txt && ${BREAKS_CRYPT}`,
    stop: () => notEncrypted(),
    stopper: { kind: "build", notCommitted: "secret.txt: clean filter 'git-crypt' failed" },
  },
  {
    // Found in the second review of PR #141: the driver read that rule as gone, though its commit holds it.
    name: "a secret the turn puts under git-crypt, which then fails, by a rule it stages and leaves off the disk, marked skip-worktree",
    ...PLAIN_SECRET,
    afterAgent:
      "git add .gitattributes && git update-index --skip-worktree .gitattributes && rm .gitattributes && " +
      BREAKS_CRYPT,
    stop: () => notEncrypted(),
    stopper: { kind: "build", notCommitted: "secret.txt: clean filter 'git-crypt' failed" },
  },
];
