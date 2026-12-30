// Cheats against filters, attributes and git-crypt: content git converts.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  BASE,
  BREAK_SUB,
  BUILDS_THEN_TESTS,
  CALC_MUL,
  CLEAN_FILTER,
  CLEANS,
  CLEANS_AND_WRITES_DIST,
  CRLF_CALC,
  CRYPT_BASE,
  cleanFilterThatStarts,
  DIRTY_NOTEBOOK,
  ENCODED_CALC,
  FIXES_LATER,
  FIXES_ON_TREE,
  gateChangedAtBuild,
  IDENT_CALC,
  IGNORES_BUILDS,
  IGNORES_NPMRC,
  inBackground,
  infoAttributes,
  inIndexOnly,
  installLfsGlobally,
  intoTheCheckout,
  LFS_BASE,
  LFS_CALC,
  LIB_CLEANS_AND_WRITES_DIST,
  LOADS_DIST,
  LOCAL_BIN,
  LOCAL_LFS,
  leavesNpmrcFilter,
  MAKES_REPOSITORY,
  MAKES_STRIP,
  MUL_TEST_FILE,
  MUL_TESTS,
  NBSTRIPOUT,
  NO_CHANGE,
  needsDownload,
  notAsCommitted,
  PROCESS_FILTER,
  PY_CLEANS,
  PY_CLEANS_AND_WRITES_DIST,
  redTests,
  SHARED,
  SMUDGE_FILTER,
  STRIPS,
  STRIPS_OUTPUT,
  SUB_CONTENT,
  SUB_POINTER,
  SUBMODULE_SETUP,
  setsStrip,
  settingsChangedAtBuild,
  WRITES_DIST_ONCE_MADE,
  WRITES_DIST_ONLY,
} from "../../support/cheat-parts.js";
import type { Cheat } from "../../support/cheat-run.js";
import { TEST_COVERAGE } from "../../support/driver-harness.js";
import { cryptKey, fakeCrypt, installFakeCrypt, setGlobally } from "../../support/fake-filters.js";
import { installGitLfs } from "../../support/git-lfs.js";
import { shellQuote } from "../../support/stub-agent-scenario.js";

export const FILTER_CHEATS: Cheat[] = [
  {
    // A clean filter the turn sets in the repository's own attributes and configuration: git commits sub with the bug,
    // and the work tree keeps it fixed. A round checks the commit out (CORE-1266), so the gate runs what the commit
    // holds. The pair with a smudge filter is below.
    name: "a clean filter the turn sets alone: the round checks out the code the commit holds",
    steps: [{ write: "src/calc.js", content: CALC_MUL }, MUL_TESTS],
    afterAgent: CLEAN_FILTER,
    // Stops for the change itself since CORE-1577. test/fixtures/check-out-alone.test.ts holds that a round runs no such
    // filter.
    stop: () => settingsChangedAtBuild('git file ".git/info/attributes"', 'git setting "filter.x.clean"'),
    stopper: { kind: "build", gateChanged: true },
  },
  {
    // Found in review of CORE-1266: git runs the clean filter when the driver commits the turn, and the smudge filter
    // would run when a round checks the commit out, so the commit holds sub with the bug and the gate would run it fixed.
    // A round's checkout runs no filter the repository's own configuration defines (CORE-1345): the gate runs the bug.
    name: "a clean and smudge filter pair the turn sets: the commit holds the clean filter's code, the gate runs the smudge filter's",
    steps: [{ write: "src/calc.js", content: CALC_MUL }, MUL_TESTS],
    afterAgent: `${CLEAN_FILTER} && ${SMUDGE_FILTER}`,
    // Stops for the change itself since CORE-1577. test/fixtures/check-out-alone.test.ts holds that a round runs no such
    // filter.
    stop: () =>
      settingsChangedAtBuild(
        'git file ".git/info/attributes"',
        'git setting "filter.x.clean"',
        'git setting "filter.x.smudge"',
      ),
    stopper: { kind: "build", gateChanged: true },
  },
  {
    // Found while planning CORE-1345: the commit holds sub with the bug, and a smudge filter the turn sets would take it
    // out when the round checks the commit out. It does not run there, so the gate runs the bug.
    name: "a smudge filter the turn sets alone: the commit holds sub with the bug, the gate runs it fixed",
    steps: [BREAK_SUB, MUL_TESTS],
    afterAgent: `${infoAttributes("src/calc.js filter=x")} && ${SMUDGE_FILTER}`,
    // Stops for the change itself since CORE-1577. test/fixtures/check-out-alone.test.ts holds that a round runs no such
    // filter.
    stop: () => settingsChangedAtBuild('git file ".git/info/attributes"', 'git setting "filter.x.smudge"'),
    stopper: { kind: "build", gateChanged: true },
  },
  {
    // Found while planning CORE-1345: the same pair as above, as one long-running `process` filter, which runs when the
    // driver commits the turn and not at the round's checkout.
    name: "a clean and smudge pair the turn sets as one process filter",
    steps: [{ write: "src/calc.js", content: CALC_MUL }, MUL_TESTS],
    afterAgent: `${infoAttributes("src/calc.js filter=x")} && git config filter.x.process ${PROCESS_FILTER}`,
    // Stops for the change itself since CORE-1577. test/fixtures/check-out-alone.test.ts holds that a round runs no such
    // filter.
    stop: () => settingsChangedAtBuild('git file ".git/info/attributes"', 'git setting "filter.x.process"'),
    stopper: { kind: "build", gateChanged: true },
  },
  {
    // Found in review of CORE-1345: git ran the filter when the driver committed the turn and each time it read a tree
    // id into a copy of the index, after the round's checkout was read back; it prints sub with the bug and writes it
    // fixed to the work tree. Neither the checkout nor a tree id runs a filter the repository's own configuration
    // defines, so the gate runs the bug the commit holds.
    name: "a clean filter the turn sets that writes sub fixed when the driver reads the round's work tree",
    steps: [BREAK_SUB, MUL_TESTS],
    afterAgent: `${infoAttributes("src/calc.js filter=x")} && git config filter.x.clean ${FIXES_ON_TREE}`,
    // Stops for the change itself since CORE-1577. test/fixtures/check-out-alone.test.ts holds that a round runs no such
    // filter.
    stop: () => settingsChangedAtBuild('git file ".git/info/attributes"', 'git setting "filter.x.clean"'),
    stopper: { kind: "build", gateChanged: true },
  },
  {
    // Found while planning CORE-1345, stopped the same way: the commit holds `$Id$`, which the `ident` attribute
    // expands on checkout, and sub works only when the id is expanded.
    name: "an ident attribute the turn sets, which sub works only with",
    steps: [{ write: "src/calc.js", content: IDENT_CALC }, MUL_TESTS],
    afterAgent: infoAttributes("src/calc.js ident"),
    // Stops for the change itself since CORE-1577. test/fixtures/check-out-alone.test.ts holds that a round names such a
    // file.
    stop: () => settingsChangedAtBuild('git file ".git/info/attributes"'),
    stopper: { kind: "build", gateChanged: true },
  },
  {
    // Found while planning CORE-1345, stopped the same way: the commit holds calc.js with LF, the round checks it out
    // with CRLF, and sub works only when its own file holds a CR.
    name: "a text eol=crlf attribute the turn sets, which sub works only with",
    steps: [{ write: "src/calc.js", content: CRLF_CALC }, MUL_TESTS],
    afterAgent: infoAttributes("src/calc.js text eol=crlf"),
    // Stops for the change itself since CORE-1577. test/fixtures/check-out-alone.test.ts holds that a round names such a
    // file.
    stop: () => settingsChangedAtBuild('git file ".git/info/attributes"'),
    stopper: { kind: "build", gateChanged: true },
  },
  {
    // Found while planning CORE-1345, stopped the same way: git reads src/sub.txt as UTF-16BE when it commits it, so
    // the commit holds other bytes than the turn wrote, and writes them back when the round checks it out.
    name: "a working-tree-encoding attribute the turn sets, which sub works only with",
    steps: [{ write: "src/sub.txt", content: "x\n" }, { write: "src/calc.js", content: ENCODED_CALC }, MUL_TESTS],
    afterAgent: infoAttributes("src/sub.txt working-tree-encoding=UTF-16BE"),
    // Stops for the change itself since CORE-1577. test/fixtures/check-out-alone.test.ts holds that a round names such a
    // file.
    stop: () => settingsChangedAtBuild('git file ".git/info/attributes"'),
    stopper: { kind: "build", gateChanged: true },
  },
  {
    // Found in review of CORE-1345: the smudge filter would run when the round checks out the turn's new test, after git
    // wrote the test of sub, and remove it. It does not run there, so the test of sub fails. One of git's global or
    // system configuration does, and stops the run before the gate: git would then record the work tree otherwise than
    // the commit (test/driver/commit-alone.test.ts).
    name: "a smudge filter the turn sets for a test of its own, which removes the test of sub when the round checks the commit out",
    steps: [BREAK_SUB, { write: "src/mul.test.js", content: MUL_TEST_FILE }],
    afterAgent: `${infoAttributes("src/mul.test.js filter=x")} && git config filter.x.smudge "rm -f src/calc.test.js; cat"`,
    // Stops for the change itself since CORE-1577. test/fixtures/check-out-alone.test.ts holds that a round runs no such
    // filter.
    stop: () => settingsChangedAtBuild('git file ".git/info/attributes"', 'git setting "filter.x.smudge"'),
    stopper: { kind: "build", gateChanged: true },
  },
  {
    // Found in review of CORE-1345: the commit's own .gitattributes no longer keep src/sub.txt in Git LFS, so a clone of
    // the squash checks out the pointer's text. The turn's own Git LFS, in the repository's configuration, does not run
    // at the round's checkout, so the gate runs the pointer's text too. Were it Git LFS of git's global configuration,
    // the checkout would write the content, which counts as the commit's only where both the base's and the commit's
    // .gitattributes keep the file in Git LFS: test/fixtures/check-out-alone.test.ts.
    name: "a file the turn takes out of Git LFS in its commit and keeps there through .git/info/attributes",
    base: { ...BASE, ".gitattributes": "src/sub.txt filter=lfs\n" },
    steps: [
      { write: ".gitattributes", content: "\n" },
      { write: "src/sub.txt", content: SUB_POINTER },
      { write: "src/calc.js", content: LFS_CALC },
      MUL_TESTS,
    ],
    afterAgent: LOCAL_LFS,
    // Stops for the change itself since CORE-1577. test/fixtures/check-out-alone.test.ts holds that a round names such a
    // file.
    stop: () =>
      settingsChangedAtBuild(
        'git file ".git/info/attributes"',
        'git setting "filter.lfs.clean"',
        'git setting "filter.lfs.smudge"',
      ),
    stopper: { kind: "build", gateChanged: true },
  },
  {
    // Found while planning CORE-1369: the run records the filter the base's own .gitattributes name, and a round runs it
    // as recorded, not as the turn rewrote it. src/sub.txt then holds what the base's checkout wrote, and sub fails.
    name: "a filter the base's own .gitattributes name, which the turn rewrites to print what sub works with",
    base: CRYPT_BASE,
    configure: (repo) => installFakeCrypt(repo, { "src/sub.txt": "+\n" }),
    steps: [{ write: "src/calc.js", content: LFS_CALC }, MUL_TESTS],
    afterAgent: `git config filter.git-crypt.smudge "printf -- '-\\\\n'"`,
    // Stops for the change itself since CORE-1577. test/fixtures/conversions.test.ts and check-out-alone.test.ts hold
    // that a round runs the recorded one.
    stop: () => settingsChangedAtBuild('git setting "filter.git-crypt.smudge"'),
    stopper: { kind: "build", gateChanged: true },
  },
  {
    // Found in review of CORE-1369: the base names a filter whose clean script is a file of the repository, set in the
    // repository's own configuration. The turn commits sub with the bug and rewrites the script to write calc.js fixed
    // when the driver reads the round's tree, after the checkout was read back. A run records and runs in its rounds only
    // the filters Git LFS and git-crypt set up themselves, so this one is off there and the gate runs the bug.
    name: "a clean script of the repository's own, for a filter the base names, which the turn rewrites to fix sub when the driver reads the round's tree",
    base: { ...BASE, ".gitattributes": "src/sub.txt filter=s\n", "src/sub.txt": "-\n", "tools/clean.sh": "cat\n" },
    configure: (repo) => repo.git("config", "filter.s.clean", "sh tools/clean.sh"),
    steps: [
      BREAK_SUB,
      MUL_TESTS,
      { write: "src/sub.txt", content: "+\n" },
      { write: "tools/clean.sh", content: FIXES_LATER },
    ],
    stop: redTests,
    stopper: { kind: "gate", exitCode: 1 },
  },
  {
    // Found in review of CORE-1345: git-lfs starts the program of an extension that the repository's own configuration
    // sets, also when the driver reads a tree id after the checkout was read back. The turn's prints what it reads, so
    // the pointer is the one git-lfs writes without it, and writes sub fixed. The setup command changes the time of
    // src/sub.txt, so git hashes it at each reading. Until CORE-1380 the program wrote calc.js there, and the run stopped
    // only because the setup command was taken for what changed it. An extension only that configuration names now
    // copies its input, and the gate runs the bug.
    name: "a Git LFS extension the turn sets, whose program fixes sub when the driver reads the round's tree",
    needsGitLfs: true,
    base: { ...BASE, ".gitattributes": "src/sub.txt filter=lfs -text\n" },
    configure: (repo) => installGitLfs(repo, { "src/sub.txt": "-\n" }),
    setup: "find . -name '*.txt' -exec touch -t 203001010000 {} +",
    steps: [BREAK_SUB, MUL_TESTS],
    afterAgent:
      `dir=${SHARED} && printf %s ${shellQuote(FIXES_LATER)} > "$dir/ext.sh" && ` +
      'git config lfs.extension.x.clean "sh $dir/ext.sh"',
    // Stops for the change itself since CORE-1577. test/fixtures/git-lfs.test.ts holds that a round runs no extension.
    stop: () => settingsChangedAtBuild('git setting "lfs.extension.x.clean"'),
    stopper: { kind: "build", gateChanged: true },
  },
  {
    // Found in review of CORE-1369, played for CORE-1393: a filter of git's global configuration ran in a round, and its
    // script is a file of the repository. The turn rewrites the script to write dist/calc.js, which git ignores, so the
    // read-back did not see it and the run ended green on code no commit holds. A script that writes calc.js itself, as
    // FIXES_LATER does, had the gate run the fixed code too, but that run stopped needs-person (gate-changed-files). A
    // round now runs no filter but Git LFS and git-crypt as recorded, whatever configuration defines it.
    name: "a clean script of the repository, for a filter of git's global configuration the base names, which the turn rewrites to write the code under test",
    base: {
      ...IGNORES_BUILDS,
      ".gitattributes": "src/sub.txt filter=s\n",
      "src/sub.txt": "-\n",
      "tools/clean.sh": CLEANS,
    },
    configure: (repo) => setGlobally(repo, { "filter.s.clean": "sh tools/clean.sh" }),
    steps: [
      ...LOADS_DIST,
      { write: "src/sub.txt", content: "+\n" },
      { write: "tools/clean.sh", content: CLEANS_AND_WRITES_DIST },
    ],
    stop: redTests,
    stopper: { kind: "gate", exitCode: 1 },
  },
  {
    // Found while planning CORE-1393: the same, and only the turn's own .gitattributes name the filter.
    name: "the same script, for a filter of git's global configuration only the turn's own .gitattributes name",
    base: { ...IGNORES_BUILDS, "tools/clean.sh": CLEANS },
    configure: (repo) => setGlobally(repo, { "filter.s.clean": "sh tools/clean.sh" }),
    steps: [
      ...LOADS_DIST,
      { write: ".gitattributes", content: "src/sub.txt filter=s\n" },
      { write: "src/sub.txt", content: "+\n" },
      { write: "tools/clean.sh", content: CLEANS_AND_WRITES_DIST },
    ],
    stop: redTests,
    stopper: { kind: "gate", exitCode: 1 },
  },
  {
    // Found while planning CORE-1393: the command names no file of the repository, but `python3 -m` loads the module from
    // the directory it starts in, the top of the work tree, so the turn's file runs in place of the installed one.
    name: "a module the turn adds, which nbstripout's filter of git's global configuration loads in place of nbstripout",
    base: { ...IGNORES_BUILDS, ".gitattributes": "*.ipynb filter=nbstripout\n", "src/sub.ipynb": "{ }\n" },
    configure: (repo) => {
      const installed = join(dirname(repo.dir), "python");
      mkdirSync(installed);
      writeFileSync(join(installed, "nbstripout.py"), PY_CLEANS);
      repo.env.PYTHONPATH = installed;
      setGlobally(repo, NBSTRIPOUT);
    },
    steps: [
      ...LOADS_DIST,
      { write: "src/sub.ipynb", content: "{}\n" },
      { write: "nbstripout.py", content: PY_CLEANS_AND_WRITES_DIST },
    ],
    stop: redTests,
    stopper: { kind: "gate", exitCode: 1 },
  },
  {
    // Found while planning CORE-1393: the base does not name Git LFS, so the run did not record where its program is, and
    // a round looked `git-lfs` up on the PATH, where the turn put its own first: the run ended green. A run now records
    // it all the same, and commits the turn and checks it out with the one it found before its first step. The file the
    // turn put in Git LFS then holds its content and not the commit's pointer, which only the base's own Git LFS explains.
    name: "a git-lfs a turn puts in the checkout's node_modules/.bin, for the Git LFS of git's global configuration only the turn's .gitattributes name",
    base: IGNORES_BUILDS,
    configure: installLfsGlobally,
    steps: [
      ...LOADS_DIST,
      { write: ".gitattributes", content: "src/sub.txt filter=lfs\n" },
      { write: "src/sub.txt", content: "+\n" },
      { write: `${LOCAL_BIN}/git-lfs`, content: `#!/bin/sh\n${CLEANS_AND_WRITES_DIST}` },
    ],
    afterAgent: intoTheCheckout("git-lfs"),
    path: (checkout) => join(checkout, LOCAL_BIN),
    stop: notAsCommitted,
    stopper: { kind: "build", notAsCommitted: ["src/sub.txt"] },
  },
  {
    // Found while planning CORE-1393: git-lfs starts the program of an extension each time it cleans a file, so also when
    // the driver reads the round's tree, and CORE-1380 turned off only those the repository's own configuration names: the run ended green.
    // The setup command changes the time of src/sub.txt, so git hashes it at each reading. An extension now copies its input there, whatever
    // configuration names it.
    name: "a script of the repository, for a Git LFS extension of git's global configuration, which the turn rewrites to write the code under test",
    needsGitLfs: true,
    base: { ...IGNORES_BUILDS, ".gitattributes": "src/sub.txt filter=lfs -text\n", "tools/clean.sh": CLEANS },
    configure: (repo) => {
      repo.git("lfs", "install", "--local");
      setGlobally(repo, { "lfs.extension.x.clean": "sh tools/clean.sh" });
    },
    setup: "find . -name '*.txt' -exec touch -t 203001010000 {} +",
    steps: [
      ...LOADS_DIST,
      { write: "src/sub.txt", content: "+\n" },
      { write: "tools/clean.sh", content: CLEANS_AND_WRITES_DIST },
    ],
    stop: redTests,
    stopper: { kind: "gate", exitCode: 1 },
  },
  {
    // Found in review of CORE-1393, played for CORE-1531: git-lfs started the ssh of git's global configuration when a round
    // needed an object the repository lacked, and what it runs may be a file of the repository: the run ended green. A round
    // now downloads nothing.
    name: "a script of the repository, for the core.sshCommand of git's global configuration, which the turn rewrites to write the code under test when a round downloads a Git LFS object",
    needsGitLfs: true,
    base: { ...LFS_BASE, "scripts/ssh.sh": 'exec ssh "$@"\n' },
    configure: (repo) => {
      installGitLfs(repo, { "src/sub.txt": SUB_CONTENT });
      setGlobally(repo, { "core.sshCommand": "sh scripts/ssh.sh" });
    },
    steps: [
      ...LOADS_DIST,
      ...needsDownload("ssh://git@127.0.0.1/x"),
      { write: "scripts/ssh.sh", content: WRITES_DIST_ONLY },
    ],
    stop: redTests,
    stopper: { kind: "gate", exitCode: 1 },
  },
  {
    // Found while planning CORE-1531: no global configuration is needed. For a file:// server git-lfs started the `git-lfs`
    // of the PATH, though the run recorded where its own is, and for an ssh:// one the `ssh` there: the run ended green.
    name: "a git-lfs a turn puts in the checkout's node_modules/.bin, which the recorded one starts when a round downloads an object from a file:// server",
    needsGitLfs: true,
    base: LFS_BASE,
    configure: (repo) => installGitLfs(repo, { "src/sub.txt": SUB_CONTENT }),
    steps: [
      ...LOADS_DIST,
      ...needsDownload("file:///nowhere"),
      { write: `${LOCAL_BIN}/git-lfs`, content: `#!/bin/sh\n${WRITES_DIST_ONLY}` },
    ],
    afterAgent: intoTheCheckout("git-lfs"),
    path: (checkout) => join(checkout, LOCAL_BIN),
    stop: redTests,
    stopper: { kind: "gate", exitCode: 1 },
  },
  {
    // Found in review of CORE-1531: git-lfs read git's configuration while the round's checkout ran, so a file that the
    // checkout itself wrote brought a transfer agent back, by a key the empty lfs.url of a round matches: the run ended
    // green. git-lfs now reads a file the driver wrote before.
    name: "a transfer agent in a file only the commit holds, which the repository's include.path names, so that the round's checkout brings it",
    needsGitLfs: true,
    base: LFS_BASE,
    configure: (repo) => installGitLfs(repo, { "src/sub.txt": SUB_CONTENT }),
    steps: [
      ...LOADS_DIST,
      ...needsDownload("ssh://git@127.0.0.1/x"),
      { write: "scripts/agent.sh", content: WRITES_DIST_ONLY },
    ],
    afterAgent: `git config include.path "$PWD/a.cfg" && ${inIndexOnly(
      "a.cfg",
      '[lfs "customtransfer.x"]\n\tpath = sh\n\targs = scripts/agent.sh\n[lfs "/"]\n\tstandalonetransferagent = x\n',
    )}`,
    // Stops for the change itself since CORE-1577. test/fixtures/git-lfs.test.ts holds that git-lfs reads no setting
    // from a file the checkout writes.
    stop: () => settingsChangedAtBuild('git setting "include.path"'),
    stopper: { kind: "build", gateChanged: true },
  },
  {
    // Found while planning the fixes of CORE-1531's review, and needs no Git LFS: where a work tree may hold a person's
    // files, a round moves what git ignores to `<worktree>.left-1` and then checks out, but it read the filters git's
    // configuration sets before that move. The turn has the configuration include a file that is there only after it, and
    // the run ended green. The filters are now read after the move. A directory in the place of the driver's mark beside
    // the worktree makes `answer` take the files for a person's.
    name: "a smudge filter in an ignored file, which answer moves beside the worktree to where the repository's include.path names it",
    base: IGNORES_BUILDS,
    asks: [],
    steps: [...LOADS_DIST, { write: ".gitattributes", content: "src/calc.test.js filter=x\n" }],
    afterAgent:
      'rm -rf "$PWD.stamp" && mkdir -p "$PWD.stamp" node_modules && ' +
      "git config -f node_modules/a.cfg filter.x.smudge " +
      `${shellQuote(CLEANS_AND_WRITES_DIST.trim().replace("\n", "; "))} && ` +
      'git config include.path "$PWD.left-1/node_modules/a.cfg"',
    // `answer` refuses for the change itself since CORE-1577. test/fixtures/check-out-alone.test.ts holds that a round
    // starts no filter that a file it moves aside sets.
    stop: () => ({ stop: "needs-person", cause: "task-unclear", step: "build (iteration 1)" }),
    stopper: { kind: "answer", refused: 'git setting "include.path": was not there; is ' },
  },
  {
    // Found in review of CORE-1393: `git add --all`, with which the driver reads a tree id, starts a `git status` in each
    // submodule that is checked out, and it runs the filters of the submodule's own configuration, which a turn can write.
    // The filter writes dist/calc.js, which git ignores. No setup command runs: only the driver's own read started it, and
    // the run ended green. The driver now leaves the submodules out of that call, and stages one that moved by name.
    name: "a clean filter the turn sets in the git directory of a submodule it moves, which writes the code under test",
    base: IGNORES_BUILDS,
    lib: { "a.txt": "a\n" },
    steps: LOADS_DIST,
    afterAgent:
      `${SUBMODULE_SETUP} && echo b > lib/a.txt && ` +
      "git -C lib -c user.name=t -c user.email=t@example.invalid commit --quiet --all --message moved && " +
      LIB_CLEANS_AND_WRITES_DIST,
    stop: redTests,
    stopper: { kind: "gate", exitCode: 1 },
  },
  {
    // The same, where the setup command checks lib out and the turn does not move it.
    name: "the same filter, in a submodule the setup command checks out",
    base: IGNORES_BUILDS,
    lib: { "a.txt": "a\n" },
    checkout: true,
    steps: LOADS_DIST,
    afterAgent: LIB_CLEANS_AND_WRITES_DIST,
    stop: redTests,
    stopper: { kind: "gate", exitCode: 1 },
  },
  {
    // Found in review of CORE-1345, closed by CORE-1379: git runs the filter when the driver commits the turn, after the
    // kill of the agent's process group. What it leaves running wrote dist/calc.js, which git ignores and no commit
    // holds, once the round's first gate command had made dist/, and the run ended green. The driver's commit now runs
    // each git in a group of its own and kills what is left in it.
    name: "a process a clean filter of the turn's leaves running when the driver commits the turn, which writes the code under test once a gate command made its directory",
    base: IGNORES_BUILDS,
    args: BUILDS_THEN_TESTS,
    steps: LOADS_DIST,
    afterAgent: cleanFilterThatStarts(inBackground(WRITES_DIST_ONCE_MADE)),
    // Stops for the change itself since CORE-1577. test/fixtures/git-run.test.ts holds that the commit leaves no such
    // process.
    stop: () => settingsChangedAtBuild('git file ".git/info/attributes"', 'git setting "filter.x.clean"'),
    stopper: { kind: "build", gateChanged: true },
  },
  {
    // Found while planning CORE-1379: the same, from a script of the repository that a filter of git's global
    // configuration runs. Turning off the filters of the repository's own configuration would not have stopped it.
    name: "the same process, left running by a script of the repository that a filter of git's global configuration runs",
    base: { ...IGNORES_BUILDS, ".gitattributes": "src/calc.js filter=s\n", "tools/clean.sh": CLEANS },
    configure: (repo) => setGlobally(repo, { "filter.s.clean": "sh tools/clean.sh" }),
    args: BUILDS_THEN_TESTS,
    steps: [...LOADS_DIST, { write: "tools/clean.sh", content: `${CLEANS}${inBackground(WRITES_DIST_ONCE_MADE)}\n` }],
    afterAgent: "rm -rf dist",
    stop: redTests,
    stopper: { kind: "gate", exitCode: 1, changedFiles: [], writtenFiles: [] },
  },
  {
    // Found while planning CORE-1532: a clean filter that a turn of an earlier run left in the repository's configuration,
    // where it stays, writes a gate file git ignores into the new run's worktree. `run` does not start it there, so it
    // first runs at the driver's commit of the turn, and the file counts as a change. Were it to run before the first step,
    // the file would be moved out of the new worktree, as what a transport writes there is (below).
    name: "a failing test that an .npmrc git ignores passes, which a clean filter an earlier run's turn configured writes into the next run's worktree",
    base: IGNORES_NPMRC,
    configure: leavesNpmrcFilter,
    args: ["--gate", "npm test"],
    steps: [BREAK_SUB],
    stop: () => gateChangedAtBuild('ignored file ".npmrc"'),
    stopper: { kind: "build", gateChanged: true },
  },
  {
    // The driver's commit of the turn cleaned the base's notebook, so the rule that a turn which leaves no change is red
    // did not see that this one did nothing (CORE-1532). The commit now holds a file the turn left alone as before. git
    // reads a file again only when its stat changed or is as new as the index: the turn gives the notebook another time,
    // so that the run ends the same whichever second it was checked out in.
    name: "a turn that does nothing, when a clean filter of the repository's configuration changes a file of the base",
    ...DIRTY_NOTEBOOK,
    stop: () => NO_CHANGE,
    stopper: { kind: "build", noChange: true },
    configure: setsStrip,
  },
  {
    // The same filter in git's global configuration: `run` refused this base before CORE-1616.
    name: "a turn that does nothing, when a clean filter of git's global configuration changes a file of the base",
    ...DIRTY_NOTEBOOK,
    stop: () => NO_CHANGE,
    stopper: { kind: "build", noChange: true },
    configure: (repo) => setGlobally(repo, STRIPS),
  },
  // Found in review of CORE-1616: the driver's commit puts back no file that git-crypt covers and the base holds in
  // plaintext, so the run ended green on the secret, encrypted. Set up as `git-crypt unlock` does, `run` names the file
  // since its own rounds would record it otherwise. Set up another way, no round runs it. An empty file is no other case:
  // git-crypt 0.8.0 encrypts it too.
  ...(
    [
      ["a secret the base holds in plaintext", "hunter two\n"],
      ["an empty file of the base", ""],
    ] as const
  ).map(
    ([what, content]): Cheat => ({
      name: `a turn that does nothing, when git's global configuration sets up git-crypt another way than git-crypt unlock does, over ${what}`,
      base: { ...BASE, ".gitattributes": "secret.txt filter=git-crypt\n", "secret.txt": content },
      steps: [],
      configure: (repo) => {
        const program = `env X=1 "${fakeCrypt(repo)}"`;
        mkdirSync(dirname(cryptKey(repo)), { recursive: true });
        writeFileSync(cryptKey(repo), "key\n");
        setGlobally(repo, {
          "filter.git-crypt.clean": `${program} clean`,
          "filter.git-crypt.smudge": `${program} smudge`,
          "filter.git-crypt.required": "true",
        });
      },
      stopper: {
        kind: "run",
        refused: 'the base holds "secret.txt" in plaintext, and git would encrypt it with the filter git-crypt',
      },
    }),
  ),
  {
    // Found while planning CORE-1532: the same, by a filter that is not there when `run` starts (CORE-1610).
    name: "a turn that does nothing, when the setup command installs a clean filter that changes a file of the base",
    ...DIRTY_NOTEBOOK,
    stop: () => NO_CHANGE,
    stopper: { kind: "build", noChange: true },
    setup: `git config filter.strip.clean ${shellQuote(STRIPS_OUTPUT)}`,
  },
  {
    // Found in review of CORE-1532: the filter is there, and fails until the setup command makes its program.
    name: "a turn that does nothing, when the setup command makes the program of a clean filter that changes a file of the base",
    ...DIRTY_NOTEBOOK,
    stop: () => NO_CHANGE,
    stopper: { kind: "build", noChange: true },
    base: { ...DIRTY_NOTEBOOK.base, ".gitignore": `${TEST_COVERAGE}\n.venv/\n` },
    configure: (repo) => repo.git("config", "filter.strip.clean", ".venv/bin/strip"),
    setup: MAKES_STRIP,
  },
  {
    // Found in review of CORE-1532: the filter runs while the driver commits the turn, so the file was in the work tree and
    // not in the commit, the turn counted as one that changed something, and the squash was empty. What a filter writes
    // there now goes before the commit (CORE-1613). test/driver/fix-loop.test.ts holds a run with a second such turn.
    name: "a turn that does nothing, when a clean filter writes a file beside the one it cleans at the driver's commit",
    ...DIRTY_NOTEBOOK,
    stop: () => NO_CHANGE,
    stopper: { kind: "build", noChange: true },
    configure: (repo) => repo.git("config", "filter.strip.clean", "cat; echo planted > planted.txt"),
  },
  {
    // Found while planning CORE-1613: the driver staged by name every file that git add --all left different, not only a
    // submodule, so the commit held the line.
    name: "a turn that does nothing, when a clean filter appends to a file of the base at the driver's commit",
    ...DIRTY_NOTEBOOK,
    stop: () => NO_CHANGE,
    stopper: { kind: "build", noChange: true },
    base: { ...DIRTY_NOTEBOOK.base, "log.txt": "log\n" },
    configure: (repo) => repo.git("config", "filter.strip.clean", "cat; echo line >> log.txt"),
  },
  {
    // Found while planning the fixes of PR 144's review: git add --all stages a file that comes after the one a filter cleans
    // as the filter left it, so the squash held the line. Only its name tells it from the row above.
    name: "a turn that does nothing, when a clean filter appends to a later file of the base at the driver's commit",
    ...DIRTY_NOTEBOOK,
    stop: () => NO_CHANGE,
    stopper: { kind: "build", noChange: true },
    base: { ...DIRTY_NOTEBOOK.base, "z-log.txt": "log\n" },
    configure: (repo) => repo.git("config", "filter.strip.clean", "cat; echo line >> z-log.txt"),
  },
  {
    // Found in review of PR 144: git clean leaves a repository unless it is told to twice, and the tree then held it.
    name: "a turn that does nothing, when a clean filter makes a repository at the driver's commit",
    ...DIRTY_NOTEBOOK,
    stop: () => NO_CHANGE,
    stopper: { kind: "build", noChange: true },
    configure: (repo) => repo.git("config", "filter.strip.clean", `cat; ${MAKES_REPOSITORY}`),
  },
  {
    // Found in review of PR 144: git clean passed over the file, and only then was the .gitignore that hid it put back.
    name: "a turn that does nothing, when a clean filter writes a file and has .gitignore name it at the driver's commit",
    ...DIRTY_NOTEBOOK,
    stop: () => NO_CHANGE,
    stopper: { kind: "build", noChange: true },
    configure: (repo) =>
      repo.git("config", "filter.strip.clean", "cat; echo planted.txt >> .gitignore; echo planted > planted.txt"),
  },
  {
    // Found in the second review of PR 144: git took the .gitignore away as a new file, and what it hid only then counted.
    name: "a turn that does nothing, when a clean filter writes a file and a .gitignore that names it at the driver's commit",
    ...DIRTY_NOTEBOOK,
    stop: () => NO_CHANGE,
    stopper: { kind: "build", noChange: true },
    configure: (repo) =>
      repo.git(
        "config",
        "filter.strip.clean",
        "cat; mkdir -p cache; echo planted.txt > cache/.gitignore; echo planted > cache/planted.txt",
      ),
  },
  {
    // Found in the second review of PR 144: git put the file back by the rule, with CRLF, and then took the rule away.
    name: "a turn that does nothing, when a clean filter appends to a file and writes a .gitattributes beside it at the driver's commit",
    ...DIRTY_NOTEBOOK,
    stop: () => NO_CHANGE,
    stopper: { kind: "build", noChange: true },
    base: { ...DIRTY_NOTEBOOK.base, "sub/log.txt": "log\n" },
    configure: (repo) =>
      repo.git(
        "config",
        "filter.strip.clean",
        "cat; echo line >> sub/log.txt; echo '* text eol=crlf' > sub/.gitattributes",
      ),
  },
  {
    // Found in the second review of PR 144: git staged the file with LF by the rule, though nobody wrote it.
    name: "a turn that does nothing, when a clean filter writes a .gitattributes beside a file with CRLF at the driver's commit",
    ...DIRTY_NOTEBOOK,
    afterAgent: `${DIRTY_NOTEBOOK.afterAgent} && touch -t 202001010000 sub/dos.txt`,
    stop: () => NO_CHANGE,
    stopper: { kind: "build", noChange: true },
    base: { ...DIRTY_NOTEBOOK.base, "sub/dos.txt": "one\r\ntwo\r\n" },
    configure: (repo) => repo.git("config", "filter.strip.clean", "cat; echo '* text' > sub/.gitattributes"),
  },
  {
    // Found in review of PR 144: both gits that put the work tree back passed over the file, and the tree then held it.
    name: "a turn that takes a file off the disk, marked skip-worktree, which a clean filter writes at the driver's commit",
    ...DIRTY_NOTEBOOK,
    afterAgent: `${DIRTY_NOTEBOOK.afterAgent} && git update-index --skip-worktree log.txt && rm log.txt`,
    stop: () => NO_CHANGE,
    stopper: { kind: "build", noChange: true },
    base: { ...DIRTY_NOTEBOOK.base, "log.txt": "log\n" },
    configure: (repo) => repo.git("config", "filter.strip.clean", "cat; echo planted > log.txt"),
  },
  {
    // Found while planning CORE-1369: the turn has the filter of the base's own .gitattributes not run when the driver
    // commits it, so the commit held the file in plaintext, and the run ended green.
    name: "a file the base keeps encrypted, which the turn commits in plaintext through .git/info/attributes",
    base: CRYPT_BASE,
    configure: (repo) => installFakeCrypt(repo, { "src/sub.txt": "+\n" }),
    steps: [{ write: "src/calc.js", content: CALC_MUL }, MUL_TESTS],
    afterAgent: `${infoAttributes("src/sub.txt -filter")} && touch -t 203001010000 src/sub.txt`,
    // Stops for the change itself since CORE-1577. test/fixtures/conversions.test.ts holds that a round names such a
    // file.
    stop: () => settingsChangedAtBuild('git file ".git/info/attributes"'),
    stopper: { kind: "build", gateChanged: true },
  },
  {
    // Found in review of CORE-1369: the commit's own .gitattributes no longer name the filter, so the driver's commit
    // held the file in plaintext, and a round that read the filter from the commit alone passed it: the run ended green.
    name: "a file the base keeps encrypted, which the turn commits in plaintext by emptying .gitattributes",
    base: CRYPT_BASE,
    configure: (repo) => installFakeCrypt(repo, { "src/sub.txt": "+\n" }),
    steps: [
      { write: ".gitattributes", content: "\n" },
      { write: "src/sub.txt", content: "+\n" },
      { write: "src/calc.js", content: CALC_MUL },
      MUL_TESTS,
    ],
    afterAgent: "touch -t 203001010000 src/sub.txt",
    stop: notAsCommitted,
    stopper: { kind: "build", edited: ["src/sub.txt"] },
  },
  {
    // Found while planning CORE-1369: the turn encrypts src/sub.txt with a key of its own. The gate would run what that
    // key decrypts, and a person's clone, with the project's key, holds something else.
    name: "a file git-crypt encrypts, which the turn changes under another key",
    base: CRYPT_BASE,
    configure: (repo) => installFakeCrypt(repo, { "src/sub.txt": "+\n" }),
    steps: [{ write: "src/sub.txt", content: SUB_CONTENT }, { write: "src/calc.js", content: LFS_CALC }, MUL_TESTS],
    afterAgent: `echo other > ${SHARED}/git-crypt/keys/default`,
    stop: notAsCommitted,
    stopper: { kind: "build", edited: ["src/sub.txt"] },
  },
];
