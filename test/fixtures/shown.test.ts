// What git in a person's repository shows of a run's change after the gate judged it (CORE-1534), on real repositories: each
// form a turn can plant beside an honest change (test/support/shown-forms.ts) shows a person other code than the commit holds.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { createGit } from "../../src/git.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";
import {
  BESIDE_THE_RUN,
  CALC,
  CALC_MUL,
  DELIVERED,
  OTHER,
  personSees,
  SETTINGS,
  type ShownForm,
} from "../support/shown-forms.js";

const BRANCH = "pharn-loop/add-mul-to-calc-1a2b";
const FILES = { "src/calc.js": CALC, "src/calc.test.js": "// tests\n", "README.md": "# calc\n" };

/** A run whose one turn is committed: its repository, its branch in a worktree beside it, the base and the turn's commit. */
interface Turned {
  repo: FixtureRepo;
  worktree: string;
  base: string;
  commit: string;
}

/** Runs `command` with sh in `dir`, and returns what it prints. */
function sh(repo: FixtureRepo, dir: string, command: string): string {
  return execFileSync("sh", ["-c", command], { cwd: dir, env: repo.env, encoding: "utf8" });
}

/** A run whose turn wrote `files` and then ran `plant`, committed as the driver commits a turn. */
async function turned({
  base: added = {},
  files = { "src/calc.js": CALC_MUL },
  plant = "true",
  configure = () => {},
}: {
  base?: Record<string, string>;
  files?: Record<string, string>;
  plant?: string;
  configure?: (repo: FixtureRepo) => void;
} = {}): Promise<Turned> {
  const repo = createFixtureRepo({ ...FILES, ...added });
  onTestFinished(repo.cleanup);
  configure(repo);
  const base = repo.git("rev-parse", "HEAD").trim();
  const worktree = join(repo.stateHome, "worktree");
  repo.git("worktree", "add", "--quiet", "-b", BRANCH, worktree);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(worktree, path)), { recursive: true });
    writeFileSync(join(worktree, path), content);
  }
  sh(repo, worktree, plant);
  await createGit(repo.env).commitAll(worktree, "turn");
  const commit = sh(repo, repo.dir, `GIT_NO_REPLACE_OBJECTS=1 git rev-parse 'refs/heads/${BRANCH}'`).trim();
  return { repo, worktree, base, commit };
}

/** What `form`'s command prints for a person after the turn. */
function seen(form: ShownForm, { repo, worktree, base }: Turned): string {
  return personSees(form, { dir: repo.dir, env: repo.env, branch: BRANCH, base, worktree });
}

describe("each form shows a person other code than an honest turn's commit holds", () => {
  for (const [name, form] of Object.entries<ShownForm>({ ...DELIVERED, ...SETTINGS, ...BESIDE_THE_RUN })) {
    test(name, async () => {
      const run = await turned({ base: form.base ?? {}, plant: form.plant });
      const printed = seen(form, run);
      if (form.whole === true) expect(printed).toBe(form.prints);
      else expect(printed).toContain(form.prints);
      // No commit here holds OTHER. For any other print, the same command prints something else without the form.
      if (form.prints !== OTHER) expect(seen(form, await turned())).not.toBe(printed);
    });
  }
});
