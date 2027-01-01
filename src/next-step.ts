import { CONFIG_PATH } from "./config.js";
import { codeIn } from "./init/skeleton.js";

// What a person does next where a repository has nothing yet for a run to start from (CORE-1925), in one line each: the
// refusals of `run` and the summary of a run whose base is red end with it. Told by file names alone.

const COMMIT = "commit your files: a run starts from the commit HEAD points to";

/** What a run needs of a project it finds no commands in. */
const ANY_LANGUAGE =
  "commit a test command that passes and writes an lcov or Cobertura report, and name both with gate and coverage in " +
  CONFIG_PATH;

const NEW_PROJECT =
  "for a new Node project, run pharn-loop init --new --agent <agent>, then npm install, and commit the files; for " +
  `another language, ${ANY_LANGUAGE}`;

/** The next step where the commit a run starts from has no package.json, or there is none. `names` are the entries of the work tree's root. */
export function projectStep(names: readonly string[]): string {
  if (names.includes("package.json")) return COMMIT;
  return codeIn(names).length === 0 ? NEW_PROJECT : ANY_LANGUAGE;
}

/**
 * The next step of a run whose base is red. `base` are the paths of the files its base holds, or null when git did not
 * say, `names` the entries of the work tree's root now, and `setup` whether the run had a setup command.
 */
export function baseRedStep(base: Iterable<string> | null, names: readonly string[], setup: boolean): string {
  if (base !== null) {
    const roots = new Set([...base].map((path) => path.split("/", 1)[0] as string));
    if (codeIn(roots).length === 0) return projectStep(names);
  }
  const packages = setup
    ? ""
    : `; a run's worktree has no installed packages: setup in ${CONFIG_PATH}, such as "npm ci", installs them`;
  return `make the gate pass on the commit you start from, commit that, and start the run again${packages}`;
}
