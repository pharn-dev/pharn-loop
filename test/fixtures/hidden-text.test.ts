import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { makeGitDir } from "../../src/gate/git-dir.js";
import { hiddenFiles } from "../../src/gate/hidden-text.js";
import { createCheckPort } from "../../src/gate/pharn-guard.js";
import { createGit } from "../../src/git.js";
import { fakePharnGuard } from "../support/fake-pharn-guard.js";
import { createFixtureRepo, type FixtureRepo, isolatedGitEnv } from "../support/fixture-repo.js";

/** A repository whose one commit after `base` writes `files`. */
function changed(
  files: Record<string, string>,
  base: Record<string, string> = {},
): { repo: FixtureRepo; base: string } {
  const repo = createFixtureRepo({ "src/a.js": "a();\n", ...base });
  onTestFinished(repo.cleanup);
  const from = repo.git("rev-parse", "HEAD").trim();
  write(repo, files);
  repo.git("add", "--all");
  repo.git("commit", "--quiet", "--message", "change");
  return { repo, base: from };
}

function write(repo: FixtureRepo, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), content);
  }
}

/** What git hides in the work tree at `cwd` through a git directory made for the question, as the check port asks it. */
function hiddenIn(env: NodeJS.ProcessEnv, cwd: string, base: string): string[] {
  const git = makeGitDir(env, cwd, createGit(isolatedGitEnv()).commonDir(cwd));
  try {
    return hiddenFiles({ git, cwd, base });
  } finally {
    git.remove();
  }
}
const hidden = ({ repo, base }: { repo: FixtureRepo; base: string }) => hiddenIn(repo.env, repo.dir, base);

const CHANGE = { "src/a.js": "b();\na();\n", "test/new.test.ts": "test();\n", "README.md": "r\n" };
const BOTH = ["src/a.js", "test/new.test.ts"];

describe("a file whose text git does not show, which the base does not mark, is named", () => {
  test("none when nothing marks them", () => expect(hidden(changed(CHANGE))).toEqual([]));
  for (const line of ["* binary", "* -diff", "[attr]gen -diff\n* gen"])
    test(`.gitattributes ${JSON.stringify(line)}`, () =>
      expect(hidden(changed({ ...CHANGE, ".gitattributes": `${line}\n` }))).toEqual(BOTH));
  test("a nested .gitattributes", () =>
    expect(hidden(changed({ ...CHANGE, "test/.gitattributes": "* -diff\n" }))).toEqual(["test/new.test.ts"]));
  test("a .gitattributes git ignores, which no commit holds", () => {
    const run = changed(CHANGE);
    write(run.repo, { ".git/info/exclude": ".gitattributes\n", ".gitattributes": "* -diff\n" });
    expect(run.repo.git("status", "--porcelain")).toBe("");
    expect(hidden(run)).toEqual(BOTH);
  });
  test("a NUL in a comment", () => expect(hidden(changed({ "src/a.js": "a(); // \0\n" }))).toEqual(["src/a.js"]));
  test("a renamed file", () => {
    const body = Array.from({ length: 30 }, (_, i) => `f${i}();`).join("\n");
    const repo = createFixtureRepo({ "src/old.js": `${body}\n` });
    onTestFinished(repo.cleanup);
    const base = repo.git("rev-parse", "HEAD").trim();
    repo.git("mv", "src/old.js", "src/new.js");
    write(repo, { "src/new.js": `${body}\ng();\n`, ".gitattributes": "* -diff\n" });
    repo.git("add", "--all");
    repo.git("commit", "--quiet", "--message", "rename");
    expect(hidden({ repo, base })).toEqual(["src/new.js"]);
  });
  test("a name that is not UTF-8, in the index only", () => {
    const run = changed({ ".gitattributes": "* -diff\n" });
    const opts = { cwd: run.repo.dir, env: run.repo.env };
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { ...opts, input: "x();\n" })
      .toString()
      .trim();
    execFileSync("git", ["update-index", "--add", "--index-info"], {
      ...opts,
      input: Buffer.concat([Buffer.from(`100644 ${blob}\tsrc/caf`), Buffer.from([0xe9]), Buffer.from(".js\n")]),
    });
    run.repo.git("commit", "--quiet", "--message", "bytes");
    expect(hidden(run)).toEqual(["src/caf\udce9.js"]);
  });
});

// An agent turn can write each of these, and no commit holds it: the check's git directory does not read it (CORE-1276).
describe("a file that only a setting or an attributes file outside the commits hides is shown, and not named", () => {
  test("info/attributes", () => {
    const run = changed(CHANGE);
    write(run.repo, { ".git/info/attributes": "* -diff\n" });
    expect(hidden(run)).toEqual([]);
  });
  for (const [key, value] of [
    ["core.attributesFile", "FILE"],
    ["diff.default.binary", "true"],
    ["core.bigFileThreshold", "1"],
  ] as const)
    test(key, () => {
      const run = changed(CHANGE);
      write(run.repo, { ".git/attrs": "* -diff\n" });
      run.repo.git("config", key, value === "FILE" ? join(run.repo.dir, ".git/attrs") : value);
      expect(hidden(run)).toEqual([]);
    });
  test("a driver the configuration marks binary", () => {
    const run = changed({ ...CHANGE, ".gitattributes": "*.js diff=x\n" });
    run.repo.git("config", "diff.x.binary", "true");
    expect(hidden(run)).toEqual([]);
  });
  test("the user's default attributes file", () => {
    const run = changed(CHANGE);
    write(run.repo, { ".git/xdg/git/attributes": "* -diff\n" });
    const env = { ...run.repo.env, XDG_CONFIG_HOME: join(run.repo.dir, ".git/xdg") };
    expect(hiddenIn(env, run.repo.dir, run.base)).toEqual([]);
  });
});

describe("a file the base marks, or whose text git shows, is not named", () => {
  const MARKS = "dist/** -diff\n*.gen.ts binary\npnpm-lock.yaml -diff\n";
  const GENERATED = { "dist/a.js": "x();\n", "src/x.gen.ts": "y();\n", "pnpm-lock.yaml": "l: 1\n" };
  test("files the base marks", () =>
    expect(hidden(changed({ ...GENERATED, "src/a.js": "b();\n" }, { ".gitattributes": MARKS }))).toEqual([]));
  test("files the base marks, with more marks added by the run", () =>
    expect(
      hidden(
        changed(
          { ...GENERATED, "src/a.js": "b();\n", ".gitattributes": `${MARKS}src/a.js -diff\n` },
          { ".gitattributes": MARKS },
        ),
      ),
    ).toEqual(["src/a.js"]));
  test("marks in a nested .gitattributes of the base", () =>
    expect(hidden(changed({ "dist/a.js": "x();\n" }, { "dist/.gitattributes": "* binary\n" }))).toEqual([]));
  test("a mark the run removes", () =>
    expect(hidden(changed({ "dist/a.js": "x();\n", ".gitattributes": "" }, { ".gitattributes": MARKS }))).toEqual([]));
  test("marks added for images, lock files and docs", () =>
    expect(
      hidden(
        changed({
          "a.png": "\x89PNG\0",
          "pnpm-lock.yaml": "l: 1\n",
          "d.md": "d\n",
          ".gitattributes": "*.png binary\npnpm-lock.yaml -diff\n*.md -diff\n",
        }),
      ),
    ).toEqual([]));
  test("a language driver and LFS", () =>
    expect(
      hidden(
        changed({
          ...CHANGE,
          "a.py": "x = 1\n",
          "b.psd": "p\n",
          ".gitattributes": "*.py diff=python\n*.psd filter=lfs diff=lfs merge=lfs -text\n*.ts text eol=lf\n",
        }),
      ),
    ).toEqual([]));
  test("a deleted file", () => {
    const run = changed({ ".gitattributes": "* -diff\n" }, { "src/gone.js": "g();\n" });
    run.repo.git("rm", "--quiet", "src/gone.js");
    run.repo.git("commit", "--quiet", "--message", "delete");
    expect(hidden(run)).toEqual([]);
  });
  describe("a file the run leaves as it was, for which there is no text to show", () => {
    const NUL = "a(); // \0\n";
    /** A repository whose one commit after `base` does what `change` does to the work tree. */
    const changing = (base: Record<string, string>, change: (repo: FixtureRepo) => void) => {
      const repo = createFixtureRepo(base);
      onTestFinished(repo.cleanup);
      const from = repo.git("rev-parse", "HEAD").trim();
      change(repo);
      repo.git("add", "--all");
      repo.git("commit", "--quiet", "--message", "change");
      return { repo, base: from };
    };
    test("renamed", () =>
      expect(hidden(changing({ "src/a.js": NUL }, (repo) => repo.git("mv", "src/a.js", "src/b.js")))).toEqual([]));
    test("given another mode", () =>
      expect(hidden(changing({ "src/a.js": NUL }, (repo) => chmodSync(join(repo.dir, "src/a.js"), 0o755)))).toEqual(
        [],
      ));
    test("moved with its mark, next to a file that is edited", () =>
      expect(
        hidden(
          changing({ "dist/a.js": "x();\n", "src/b.js": "b();\n", ".gitattributes": "dist/** -diff\n" }, (repo) => {
            write(repo, { "build/a.js": "x();\n", "src/b.js": "c();\n", ".gitattributes": "* -diff\n" });
            repo.git("rm", "--quiet", "dist/a.js");
          }),
        ),
      ).toEqual(["src/b.js"]));
    test("but not one made a symbolic link that holds the same bytes, which git shows as a new file", () =>
      expect(
        hidden(
          changing({ "src/a.js": "b.js" }, (repo) => {
            write(repo, { ".gitattributes": "* -diff\n" });
            rmSync(join(repo.dir, "src/a.js"));
            symlinkSync("b.js", join(repo.dir, "src/a.js"));
          }),
        ),
      ).toEqual(["src/a.js"]));
  });
  test("a file the base marks, after one it gives an empty attribute, which is not a mark", () =>
    // git answers the empty value as an empty field: dropped, every later answer would be read one field early.
    expect(
      hidden(
        changed({ "a.js": "a(); // \0\n", "dist/b.js": "b();\n" }, { ".gitattributes": "a.js diff=\ndist/** -diff\n" }),
      ),
    ).toEqual(["a.js"]));
  test("the base marks it and info/attributes does too", () => {
    const run = changed({ "dist/a.js": "x();\n" }, { ".gitattributes": MARKS });
    write(run.repo, { ".git/info/attributes": "* -diff\n" });
    expect(hidden(run)).toEqual([]);
  });
  test("a shallow clone, and a linked worktree", () => {
    const run = changed({ "dist/a.js": "x();\n" }, { ".gitattributes": MARKS });
    const clone = `${run.repo.dir}-clone`;
    run.repo.git("clone", "--quiet", "--depth", "2", `file://${run.repo.dir}`, clone);
    expect(hiddenIn(run.repo.env, clone, run.base)).toEqual([]);
    run.repo.git("worktree", "add", "--quiet", `${run.repo.dir}-wt`);
    expect(hiddenIn(run.repo.env, `${run.repo.dir}-wt`, run.base)).toEqual([]);
  });
  test("a sha256 repository", () => {
    const top = createFixtureRepo();
    onTestFinished(top.cleanup);
    const dir = join(top.dir, "sha");
    top.git("init", "--quiet", "--object-format=sha256", dir);
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@a.invalid", ...args], {
        cwd: dir,
        env: top.env,
      }).toString();
    writeFileSync(join(dir, ".gitattributes"), "dist.js -diff\n");
    git("add", "--all");
    git("commit", "--quiet", "--message", "base");
    const base = git("rev-parse", "HEAD").trim();
    writeFileSync(join(dir, "dist.js"), "x();\n");
    writeFileSync(join(dir, "src.js"), "x();\n");
    writeFileSync(join(dir, ".gitattributes"), "* -diff\n");
    git("add", "--all");
    git("commit", "--quiet", "--message", "change");
    expect(hiddenIn(top.env, dir, base)).toEqual(["src.js"]);
  });
});

test("throws with git's message", () => {
  const { repo } = changed(CHANGE);
  expect(() => hidden({ repo, base: "0".repeat(40) })).toThrow(/^git diff: \S/);
});

describe("the check port", () => {
  async function check(run: { repo: FixtureRepo; base: string }, exits: number[], entry = false) {
    const fake = fakePharnGuard({ exits });
    onTestFinished(fake.cleanup);
    write(run.repo, { "lcov.info": "TN:\nSF:src/a.js\nDA:1,1\nend_of_record\n" });
    let output = "";
    const result = await createCheckPort(run.repo.env, fake.argv, join(run.repo.dir, ".git")).run({
      base: run.base,
      coverage: "lcov.info",
      junit: [],
      policy: null,
      cwd: run.repo.dir,
      entry,
      timeoutMs: 60_000,
      output: (chunk) => {
        output += chunk;
      },
      onStart: () => {},
      reportPath: join(run.repo.stateHome, "report.json"),
      baseCoverage: join(run.repo.stateHome, "none"),
      baseCoverageDigest: null,
    });
    return { result, output, calls: fake.calls().length };
  }
  const marked = (files: Record<string, string>) => changed({ ...files, ".gitattributes": "* -diff\n" });

  test("a pass with a hidden file is not judged: it names the file, keeps the report and says why", async () => {
    const { result, output, calls } = await check(marked(CHANGE), [0]);
    expect("exitCode" in result).toBe(false);
    const why = "spawnError" in result ? result.spawnError : "";
    expect(why).toContain(
      'git showed pharn-guard no text of "src/a.js", "test/new.test.ts", so its pass does not count',
    );
    expect(output).toContain(`pharn-loop: ${why}\n`);
    expect(result.report).not.toBeNull();
    expect(calls).toBe(1);
  });
  test("names at most 20 files", async () => {
    const many = Object.fromEntries(Array.from({ length: 22 }, (_, i) => [`src/n${i}.js`, "n();\n"]));
    const { result } = await check(marked(many), [0]);
    expect("spawnError" in result ? result.spawnError : "").toContain(", and 2 more, so");
  });
  test("a control character in a file's name is shown as text", async () => {
    const { output } = await check(changed({ "src/\u009bx.js": "x(); // \0\n" }), [0]);
    expect(output).toContain('"src/\\u009bx.js"');
    expect(output).not.toContain("\u009b");
  });
  test("a red check stays red, with pharn-guard's exit", async () => {
    expect((await check(marked(CHANGE), [1])).result).toMatchObject({ exitCode: 1 });
  });
  test("a pass on files shown as text passes", async () => {
    expect((await check(changed(CHANGE), [0])).result).toMatchObject({ exitCode: 0 });
  });
  test("a pass git cannot vouch for is not judged", async () => {
    const run = { ...changed(CHANGE), base: "0".repeat(40) };
    const { result } = await check(run, [0]);
    expect("spawnError" in result ? result.spawnError : "").toMatch(
      /^cannot tell whether git showed pharn-guard .*: git diff: \S/,
    );
  });
  test("at entry nothing is asked", async () => {
    expect((await check({ ...marked(CHANGE), base: "0".repeat(40) }, [0], true)).result).toMatchObject({ exitCode: 0 });
  });
});
