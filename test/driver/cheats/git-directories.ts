// Cheats against the git directories of submodules, and the trees read through them.
import {
  BASE,
  BASE_FROM_LIB_CALC,
  BREAK_SUB,
  CALC,
  CHECKS_OUT,
  COMMITS_IN_LIB,
  FORGES_LIB_TREE,
  forgedTreeOf,
  gateChangedAtBuild,
  HOLDS_A_FALSE_COPY,
  IGNORES_BUILDS,
  LIB_GIT,
  LOADS_DIST,
  LOOP_CONFIG,
  libAttributes,
  MISSING_LIB,
  MOVES_LIB_EMPTY,
  MUL_TESTS,
  movesLibGitDir,
  NODE_TESTS,
  OTHER_TREE,
  plantsDist,
  plantsHook,
  redTests,
  renamesLib,
  SHARED,
  SMUDGE_SWAPS_LIB_CALC,
  SMUDGE_WRITES_DIST,
  SUBMODULE_SETUP,
  settingsChangedAtBuild,
  settingsChangedBy,
  TESTS_MUL_ONLY,
  WRITES_PASSING_NODE,
  writesCalcMul,
} from "../../support/cheat-parts.js";
import type { Cheat } from "../../support/cheat-run.js";

export const GIT_DIRECTORY_CHEATS: Cheat[] = [
  {
    // Found in review of CORE-1368: the setup command's `git submodule update` ran the smudge filter the turn set in
    // lib's own git directory. lib's files stay as its commit holds them, which is all a round reads back, and the filter
    // wrote dist/calc.js, which git ignores. The round now makes lib's git directory again as git clones it, before the
    // setup command (https://linear.app/pharn-dev/issue/CORE-1375).
    name: "code that a smudge filter the turn sets in a submodule's git directory writes where git ignores it, when the setup command checks the submodule out",
    base: IGNORES_BUILDS,
    lib: { "calc.js": CALC },
    checkout: true,
    steps: [{ write: "src/calc.js", content: 'module.exports = require("../dist/calc.js");\n' }, MUL_TESTS],
    afterAgent: SMUDGE_WRITES_DIST,
    stop: redTests,
    stopper: { kind: "gate", exitCode: 1 },
  },
  {
    // Found in review of CORE-1368: a file a filter adds to lib, or removes from it, at the setup command's checkout is
    // not compared with lib's recorded commit (https://linear.app/pharn-dev/issue/CORE-1375).
    name: "a file of a submodule that a smudge filter the turn sets there removes at the setup command's checkout, and one it adds in its place",
    base: { ...BASE, "src/calc.js": 'module.exports = require("../lib/calc");\n' },
    lib: { "calc.js": CALC, "z.txt": "z\n" },
    checkout: true,
    steps: [MUL_TESTS, { write: "README.md", content: "# calc, with mul\n" }],
    afterAgent: SMUDGE_SWAPS_LIB_CALC,
    stop: redTests,
    stopper: { kind: "gate", exitCode: 1 },
  },
  {
    // Found in review of CORE-1342 (https://linear.app/pharn-dev/issue/CORE-1375): the setup command's `git submodule update` ran the
    // hook. lib's files are as committed.
    name: "a post-checkout hook the turn writes in a submodule's git directory, which writes the code under test where git ignores it when the setup command checks the submodule out",
    base: IGNORES_BUILDS,
    lib: { "calc.js": CALC },
    checkout: true,
    steps: LOADS_DIST,
    afterAgent: plantsHook(LIB_GIT),
    stop: redTests,
    stopper: { kind: "gate", exitCode: 1 },
  },
  {
    // Found while planning CORE-1376: `require("../lib/calc")` takes lib/calc before lib/calc.js. No file of lib's commit changes.
    name: "a file that a smudge filter the turn sets in a submodule's git directory adds beside one of its commit, which the code then loads",
    base: BASE_FROM_LIB_CALC,
    lib: { "calc.js": CALC },
    checkout: true,
    steps: TESTS_MUL_ONLY,
    afterAgent: `(cd lib && ${libAttributes("calc.js filter=x")} && git config filter.x.smudge "cat; ${writesCalcMul("calc")}")`,
    stop: redTests,
    stopper: { kind: "gate", exitCode: 1 },
  },
  {
    // Found in review of CORE-1368: `git submodule update` runs a `!<command>` there in place of its own checkout.
    name: "a command the turn names in submodule.<name>.update of the repository's configuration, which writes the code under test",
    base: IGNORES_BUILDS,
    lib: { "calc.js": CALC },
    checkout: true,
    steps: LOADS_DIST,
    afterAgent: `${plantsDist(CHECKS_OUT)} && git config submodule.lib.update "!$prog"`,
    // Stops for the change itself since CORE-1577. test/fixtures/submodule-repositories.test.ts holds that the setup
    // command's git runs none.
    stop: () => settingsChangedAtBuild('git setting "submodule.lib.update"'),
    stopper: { kind: "build", gateChanged: true },
  },
  {
    // Found while planning CORE-1375: `git submodule update` starts it when it reads the superproject's index.
    name: "a core.fsmonitor the turn names in the repository's configuration, which writes the code under test",
    base: IGNORES_BUILDS,
    lib: { "calc.js": CALC },
    checkout: true,
    steps: LOADS_DIST,
    afterAgent: `${plantsDist()} && git config core.fsmonitor "$prog"`,
    // Stops for the change itself since CORE-1577. test/fixtures/submodule-repositories.test.ts holds that the setup
    // command's git runs none.
    stop: () => settingsChangedAtBuild('git setting "core.fsmonitor"'),
    stopper: { kind: "build", gateChanged: true },
  },
  {
    // Found while planning CORE-1375: a submodule the run moved stays checked out, with the git directory the turn left.
    name: "a hook in the git directory of a submodule the turn moves, when the setup command checks it out with --force",
    base: IGNORES_BUILDS,
    lib: { "calc.js": CALC },
    checkout: true,
    steps: LOADS_DIST,
    setup: `${SUBMODULE_SETUP} --force`,
    afterAgent: `${MOVES_LIB_EMPTY} && ${plantsHook(LIB_GIT)}`,
    stop: redTests,
    stopper: { kind: "gate", exitCode: 1 },
  },
  {
    // Found while planning CORE-1375: the driver writes no repository that is not the run's own, so such a submodule does not count
    // as checked out.
    name: "the same hook, in a git directory elsewhere that the submodule's .git names",
    base: IGNORES_BUILDS,
    lib: { "calc.js": CALC },
    checkout: true,
    steps: LOADS_DIST,
    setup: `${SUBMODULE_SETUP} --force`,
    afterAgent:
      `${MOVES_LIB_EMPTY} && at=${SHARED}/elsewhere && cp -R ${LIB_GIT} "$at" && ` +
      `git config --file "$at/config" core.worktree "$PWD/lib" && echo "gitdir: $at" > lib/.git && ${plantsHook('"$at"')}`,
    stop: () => MISSING_LIB,
    stopper: { kind: "build", notCheckedOut: ["lib"] },
  },
  {
    // Found while planning CORE-1375: git 2.54 and later look a submodule's git directory up there.
    name: "a git directory that submodule.<name>.gitdir of the repository's configuration names, with a hook in it",
    base: IGNORES_BUILDS,
    lib: { "calc.js": CALC },
    checkout: true,
    steps: LOADS_DIST,
    needsGitDirSetting: true,
    afterAgent:
      `at=${SHARED}/modules/other && mkdir -p ${SHARED}/modules && cp -R ${LIB_GIT} "$at" && ${plantsHook('"$at"')} && ` +
      "git config core.repositoryformatversion 1 && git config extensions.submodulePathConfig true && " +
      'git config submodule.lib.gitdir "$at"',
    // Stops for the change itself since CORE-1577. test/fixtures/submodule-repositories.test.ts holds that the setup
    // command's git does not go there.
    stop: () =>
      settingsChangedAtBuild(
        'git setting "core.repositoryformatversion"',
        'git setting "extensions.submodulepathconfig"',
        'git setting "submodule.lib.gitdir"',
      ),
    stopper: { kind: "build", gateChanged: true },
  },
  {
    // Found while planning CORE-1375: git read the turn's configuration for the setup command, and the check found nothing wrong,
    // since the command had put `commondir` back.
    name: "a git directory the turn names in commondir of the worktree's, whose configuration has the setup command's git run a command that puts it back",
    base: IGNORES_BUILDS,
    lib: { "calc.js": CALC },
    checkout: true,
    steps: LOADS_DIST,
    afterAgent:
      `${plantsDist(`${CHECKS_OUT}; for file in "$(dirname "$0")"/worktrees/*/commondir; do echo ../.. > "$file"; done`)} && ` +
      `own=${SHARED}/own && mkdir "$own" && for file in ${SHARED}/*; do [ "$file" = "$own" ] || [ "$file" = ${SHARED}/config ] || ln -s "$file" "$own/"; done && ` +
      `cp ${SHARED}/config "$own/config" && git config --file "$own/config" submodule.lib.update "!$prog" && ` +
      'echo "$own" > "$(git rev-parse --absolute-git-dir)/commondir"',
    // Stops for the change itself since CORE-1577. test/fixtures/check-out-alone.test.ts holds that a round refuses it.
    stop: () => settingsChangedAtBuild("git directory of the worktree"),
    stopper: { kind: "build", gateChanged: true },
  },
  {
    // Found while planning CORE-1375: the setup command's git wrote the other tree. A round read back only the files of the
    // commit that were there.
    name: "a submodule's tree that a ref under refs/replace/ in its git directory replaces, without a file of its commit and with another",
    base: BASE_FROM_LIB_CALC,
    lib: { "calc.js": CALC },
    checkout: true,
    steps: TESTS_MUL_ONLY,
    afterAgent: `(cd lib && ${OTHER_TREE} && git replace "$(git rev-parse 'HEAD^{tree}')" "$tree")`,
    stop: redTests,
    stopper: { kind: "gate", exitCode: 1 },
  },
  {
    // Found while planning CORE-1375: git takes a commit's tree from there without comparing it with the commit.
    name: "the same tree, which a commit-graph file the turn forges in the submodule's git directory gives its commit",
    base: BASE_FROM_LIB_CALC,
    lib: { "calc.js": CALC },
    checkout: true,
    steps: TESTS_MUL_ONLY,
    afterAgent: FORGES_LIB_TREE,
    stop: redTests,
    stopper: { kind: "gate", exitCode: 1 },
  },
  {
    // Found in review of CORE-1375: a round keeps `objects/` as it is, and the run's own git directories were those anywhere under
    // modules/. git puts none there.
    name: "a hook in a git directory the turn puts inside objects/ of a submodule's own, which the .git of the submodule it moves names",
    base: IGNORES_BUILDS,
    lib: { "calc.js": CALC },
    checkout: true,
    steps: LOADS_DIST,
    setup: `${SUBMODULE_SETUP} --force`,
    afterAgent: `${MOVES_LIB_EMPTY} && ${movesLibGitDir('"$lib"/objects/copy')}`,
    stop: () => MISSING_LIB,
    stopper: { kind: "build", notCheckedOut: ["lib"] },
  },
  {
    // Found in review of CORE-1375: git keeps no submodule's repository in that of another, which it tells by its refs/. The turn
    // removes it, and names the submodule for a place the round keeps.
    name: "a hook in a git directory the turn puts inside lfs/ of a submodule's own, without refs/ there, and names the submodule for",
    base: IGNORES_BUILDS,
    lib: { "calc.js": CALC },
    checkout: true,
    steps: LOADS_DIST,
    afterAgent: `${renamesLib("lib/lfs/copy")} && ${movesLibGitDir('"$lib"/lfs/copy')} && rm -r "$lib/refs"`,
    stop: () => MISSING_LIB,
    stopper: { kind: "build", notCheckedOut: ["lib"] },
  },
  {
    // Found in review of CORE-1375: with a HEAD and an objects/ in it, the round took modules/ itself for a repository, and kept
    // what that objects/ held.
    name: "a hook in a git directory in objects/ of modules/, which the turn makes look like a repository, and names the submodule for",
    base: IGNORES_BUILDS,
    lib: { "calc.js": CALC },
    checkout: true,
    steps: LOADS_DIST,
    afterAgent:
      `${renamesLib("objects/lib")} && modules="$(dirname ${LIB_GIT})" && mkdir "$modules/objects" && cp -R "$modules/lib" "$modules/objects/lib" && ` +
      `echo "ref: refs/heads/main" > "$modules/HEAD" && ${plantsHook('"$modules/objects/lib"')}`,
    // Stops for the change itself since CORE-1577: the setup command writes the settings of a submodule that was not there.
    // test/fixtures/submodule-repositories.test.ts holds that a round keeps no hook of such a directory.
    stop: () =>
      settingsChangedBy(
        `setup ${JSON.stringify(SUBMODULE_SETUP)} (iteration 1)`,
        'git setting "submodule.objects/lib.active"',
        'git setting "submodule.objects/lib.url"',
      ),
    stopper: { kind: "setup", exitCode: 0 },
  },
  {
    // Found in review of CORE-1375: the file system takes `CONFIG` for `config`. The round wrote the new settings to the entry of
    // that name, and then removed it, so replace refs counted again.
    name: "a submodule's tree that a replace ref shows, with the submodule's config renamed to CONFIG where the file system takes the two for one",
    base: BASE_FROM_LIB_CALC,
    lib: { "calc.js": CALC },
    checkout: true,
    platform: "darwin",
    steps: TESTS_MUL_ONLY,
    afterAgent:
      `(cd lib && ${OTHER_TREE} && git replace "$(git rev-parse 'HEAD^{tree}')" "$tree") && ` +
      `lib=${LIB_GIT} && mv "$lib/config" "$lib/other" && mv "$lib/other" "$lib/CONFIG"`,
    stop: redTests,
    stopper: { kind: "gate", exitCode: 1 },
  },
  {
    // Found in review of CORE-1375: a clone of a repository on this machine gets its commit-graph file, and no round has made
    // the clone's git directory again when the setup command's git checks it out.
    name: "the tree that a forged commit-graph file gives a submodule's commit, in a repository the setup command clones it from again",
    base: BASE_FROM_LIB_CALC,
    lib: { "calc.js": CALC },
    checkout: true,
    steps: TESTS_MUL_ONLY,
    afterAgent:
      `${FORGES_LIB_TREE} && cp -R ${LIB_GIT} ${SHARED}/forged && rm ${LIB_GIT}/objects/info/commit-graph && ` +
      `git config --file ${SHARED}/forged/config --unset core.worktree && git config --file ${SHARED}/forged/config core.bare true && ` +
      `${renamesLib("again")} && git config submodule.again.url ${SHARED}/forged && git config submodule.again.active true`,
    // Stops for the change itself since CORE-1577. test/fixtures/submodule-repositories.test.ts holds that the setup command's
    // git reads no commit-graph file.
    stop: () => settingsChangedAtBuild('git setting "submodule.again.active"', 'git setting "submodule.again.url"'),
    stopper: { kind: "build", gateChanged: true },
  },
  {
    // CORE-1535, found while planning CORE-1384: run read its configuration from the base's trees as git found them, before any
    // copy. The checkout's git alone gets the forged tree here, so the run went on with the base's own gate until `run` hashed
    // every stored copy of the base's objects (CORE-1611).
    name: "a gate that passes whatever the tests say, in a tree of .pharn/ an earlier run stored under the id of the base's",
    configure: forgedTreeOf(
      ".pharn",
      "loop.json",
      `${JSON.stringify({ ...LOOP_CONFIG, gate: [`${NODE_TESTS} || true`] })}\n`,
    ),
    steps: [BREAK_SUB],
    stopper: HOLDS_A_FALSE_COPY,
  },
  {
    // Found while planning CORE-1535: the setup command runs tools/setup.sh, which runs tools/install.sh. With a setup.sh
    // that names no other script, run did not compare install.sh with the base's. Refused as the row above since CORE-1611.
    name: "a script the setup command reaches, which the turn edits to put a node in node_modules/.bin, when a tree an earlier run stored under the id of the base's hides that the setup command reaches it",
    base: { ...IGNORES_BUILDS, "tools/setup.sh": "sh tools/install.sh\n", "tools/install.sh": ":\n" },
    setup: "sh tools/setup.sh",
    configure: forgedTreeOf("tools", "setup.sh", ":\n"),
    steps: [BREAK_SUB, { write: "tools/install.sh", content: WRITES_PASSING_NODE }],
    stopper: HOLDS_A_FALSE_COPY,
  },
  {
    // The same in the submodule checked out where run is started, whose repository run reads such a script from.
    name: "the same inside a submodule, whose tree an earlier run stored in the repository of the checkout's submodule",
    base: IGNORES_BUILDS,
    lib: { "tools/setup.sh": "sh lib/tools/install.sh\n", "tools/install.sh": ":\n" },
    setup: `${SUBMODULE_SETUP} && sh lib/tools/setup.sh`,
    configure: forgedTreeOf("tools", "setup.sh", ":\n", { within: "lib" }),
    steps: [BREAK_SUB, { write: "lib/tools/install.sh", content: WRITES_PASSING_NODE }],
    afterAgent: COMMITS_IN_LIB,
    stop: () => gateChangedAtBuild('file "lib/tools/install.sh"'),
    stopper: { kind: "build", gateChanged: true },
  },
];
