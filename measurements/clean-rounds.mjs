// What a gate round that starts from the commit alone costs a project (CORE-1266): the setup command, then the gate
// commands twice as rounds on one work tree run them, then everything but `.git` removed, the commit checked out, and the
// setup command and the gate again, as each round after an agent turn now runs. It also counts the files git ignores that
// the second round changed. With no gate command it measures the setup command and the removal only, as the table's
// install-only rows do. It prints the table's row, the project named by its directory, and with gate commands a line
// with the files git ignores. It works on a clone with a linked worktree in <work>, which it removes, and never writes
// to <project>. Run: node measurements/clean-rounds.mjs <project> <work> "<setup>" ["<gate command>"...]
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const [project, work, setup, ...gates] = process.argv.slice(2);
if (project === undefined || work === undefined || setup === undefined) {
  throw new Error('usage: clean-rounds.mjs <project> <work> "<setup>" ["<gate command>"...]');
}
const dir = resolve(work);
if (existsSync(dir)) throw new Error(`${dir} is there already`);
mkdirSync(dir, { recursive: true });

// No GIT_ variable reaches git or a command: a GIT_DIR or GIT_INDEX_FILE could name <project>'s own.
const noGit = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: noGit, encoding: "utf8", maxBuffer: 1 << 30 });
const root = join(dir, "worktree");
const env = { ...noGit, CI: "true", PATH: `${root}/node_modules/.bin:${process.env.PATH}` };

/** Seconds `command` took; it must pass. */
function run(command, extra = {}) {
  const start = performance.now();
  const { status, stdout, stderr } = spawnSync("sh", ["-c", command], {
    cwd: root,
    env: { ...env, ...extra },
    encoding: "utf8",
    maxBuffer: 1 << 28,
  });
  if (status !== 0) throw new Error(`${command} exited ${status}\n${`${stdout}${stderr}`.slice(-2000)}`);
  return (performance.now() - start) / 1000;
}
const round = () => gates.reduce((sum, gate) => sum + run(gate), 0);

/** The stat of each file git ignores. */
function ignored() {
  const paths = git(root, "ls-files", "--others", "--ignored", "--exclude-standard", "-z").split("\0").filter(Boolean);
  return new Map(paths.map((path) => [path, lstatSync(join(root, path), { bigint: true }).ctimeNs]));
}

try {
  git(dir, "clone", "--quiet", "--no-checkout", resolve(project), "repo");
  git(join(dir, "repo"), "worktree", "add", "--quiet", "--detach", root, git(project, "rev-parse", "HEAD").trim());
  const measured = gates.length > 0;
  const first = run(setup);
  const entry = measured ? round() : null;
  const before = measured ? ignored() : null;
  const warm = measured ? round() : null;
  const after = measured ? ignored() : null;
  const changed = after === null ? null : [...after].filter(([path, time]) => before?.get(path) !== time).length;

  const start = performance.now();
  for (const name of readdirSync(root)) if (name !== ".git") rmSync(join(root, name), { recursive: true, force: true });
  rmSync(git(root, "rev-parse", "--path-format=absolute", "--git-path", "index").trim(), { force: true });
  git(root, "reset", "--hard", "--quiet");
  const removal = (performance.now() - start) / 1000;
  const again = run(setup);
  const clean = measured ? round() : null;
  // What a round now costs more: the removal, the setup again and the colder round. Each is rounded as it is printed
  // first, so the column adds up from the cells.
  const tenths = (seconds) => Math.round(seconds * 10) / 10;
  const added = tenths(removal) + tenths(again) + (clean === null || warm === null ? 0 : tenths(clean) - tenths(warm));
  const cells = [first, entry, warm, removal, again, clean, added].map((seconds) =>
    seconds === null ? "" : `${seconds.toFixed(1)} s`,
  );
  // An empty cell is written `| |`, as the table writes it.
  console.log(`|${[basename(resolve(project)), ...cells].map((cell) => (cell === "" ? " |" : ` ${cell} |`)).join("")}`);
  if (after !== null)
    console.log(`files git ignores after two rounds: ${after.size}, changed by the second: ${changed}`);
} finally {
  if (existsSync(join(dir, "repo"))) git(join(dir, "repo"), "worktree", "prune");
  rmSync(dir, { recursive: true, force: true });
}
