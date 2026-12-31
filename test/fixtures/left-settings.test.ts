import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { KEPT_VERSION, keptDir, type LeftSettings, leftSettings } from "../../src/left-settings.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";

// What a run keeps of the repository's hooks and git settings for the next one (CORE-1608), with no run.

const ID = "20261225T103500123Z-a1b2c3";
const LATER = "20261225T103500124Z-a1b2c3";
const ALIAS = 'git setting "alias.x"';
const HOOK = 'git hook ".git/hooks/pre-commit"';
const MAIN = "refs/heads/main";

let repo: FixtureRepo;
let git: string;
let config: string;
let dir: string;
let file: string;
let said: string;
let kept: LeftSettings;

/** What another process, as the next `run`, finds. */
const another = (): LeftSettings => leftSettings(dir, git, repo.env);
async function left(id = ID): Promise<{ ended: boolean; names: string[] } | null> {
  const found = another().found(id);
  if (found === null) return null;
  return { ended: found.ended, names: (await another().changes(found.before)).map(({ name }) => name) };
}
const hook = (text: string): void => writeFileSync(join(git, "hooks/pre-commit"), text, { mode: 0o755 });

beforeAll(() => {
  repo = createFixtureRepo({ "a.txt": "a\n" });
  git = join(repo.dir, ".git");
  mkdirSync(join(git, "hooks"), { recursive: true });
  config = readFileSync(join(git, "config"), "utf8");
});
afterAll(() => repo.cleanup());

beforeEach(() => {
  dir = join(mkdtempSync(join(repo.stateHome, "kept-")), "seals");
  file = join(dir, `${ID}.git-settings.json`);
  said = "";
  kept = leftSettings(dir, git, repo.env, (text) => {
    said += text;
  });
});
afterEach(() => {
  writeFileSync(join(git, "config"), config);
  rmSync(join(git, "hooks/pre-commit"), { force: true });
});

// Found in review of PR 174 (CORE-1942): the file held it as the name of a file that is not there.
test("the file holds no secret argument of a command that a setting names", async () => {
  repo.git("config", "credential.helper", `${join(git, "x.sh")} --token=abc`);
  await kept.open(ID);
  expect(readFileSync(file, "utf8")).toContain("x.sh");
  expect(readFileSync(file, "utf8")).not.toContain("token=abc");
});

describe("a run of which nothing runs at its end", () => {
  test("and that changed nothing leaves no file", async () => {
    await kept.open(ID);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(kept.runs()).toEqual([ID]);
    await kept.close(ID, false);
    expect(existsSync(file)).toBe(false);
    expect(await left()).toBeNull();
  });

  test("leaves all that is not as it found it, what a person changes later too", async () => {
    await kept.open(ID);
    repo.git("config", "alias.x", "status");
    await kept.close(ID, false);
    repo.git("config", "alias.mine", "log");
    expect(await left()).toEqual({ ended: true, names: ['git setting "alias.mine"', ALIAS] });
    const found = another().found(ID);
    expect((await another().changes(found?.before ?? {})).at(-1)?.says).toBe(
      `${ALIAS}: was not there; is "status" in ".git/config"`,
    );
  });

  test("names a hook that changes itself afterwards, until it is gone", async () => {
    await kept.open(ID);
    hook("#!/bin/sh\necho '#' >> \"$0\"\n");
    await kept.close(ID, false);
    execFileSync(join(git, "hooks/pre-commit"));
    expect((await left())?.names).toEqual([HOOK]);
    rmSync(join(git, "hooks/pre-commit"));
    expect((await left())?.names).toEqual([]);
  });

  test("names a setting that it removed, until it is put back", async () => {
    repo.git("config", "alias.x", "status");
    await kept.open(ID);
    repo.git("config", "--unset", "alias.x");
    await kept.close(ID, false);
    expect((await left())?.names).toEqual([ALIAS]);
    repo.git("config", "alias.x", "status");
    expect((await left())?.names).toEqual([]);
  });

  // What hides a change goes first, and only then can the change be seen.
  test("names a hook once the directory that hid it can be listed again", async () => {
    await kept.open(ID);
    hook("#!/bin/sh\n");
    chmodSync(join(git, "hooks"), 0o311);
    try {
      await kept.close(ID, false);
    } finally {
      chmodSync(join(git, "hooks"), 0o755);
    }
    expect((await left())?.names).toEqual([HOOK]);
  });

  test("names what it wrote in a file that a setting of the person's names, once that setting is put back", async () => {
    const program = join(git, "fsm.sh");
    writeFileSync(program, "#!/bin/sh\n");
    repo.git("config", "core.fsmonitor", program);
    await kept.open(ID);
    repo.git("config", "--unset", "core.fsmonitor");
    appendFileSync(program, "echo planted\n");
    await kept.close(ID, false);
    repo.git("config", "core.fsmonitor", program);
    expect((await left())?.names).toEqual(['git file ".git/fsm.sh"']);
    rmSync(program);
  });

  test.each<[string, () => void]>([
    ["removes", () => rmSync(dirname(file), { recursive: true })],
    ["rewrites", () => appendFileSync(file, "x")],
    [
      "puts a directory in the place of",
      () => {
        rmSync(file);
        mkdirSync(join(file, "x"), { recursive: true });
      },
    ],
  ])("names what a turn changed that %s the file, which each step writes again", async (_, does) => {
    await kept.open(ID);
    const before = readFileSync(file, "utf8");
    repo.git("config", "alias.x", "status");
    does();
    await kept.open(ID);
    expect(readFileSync(file, "utf8")).toBe(before);
    does();
    await kept.close(ID, false);
    expect((await left())?.names).toEqual([ALIAS]);
  });
});

describe("a run that did not compare at its end", () => {
  test("leaves its file as one that has not ended, also when nothing differs", async () => {
    await kept.open(ID);
    expect(await left()).toEqual({ ended: false, names: [] });
    rmSync(file);
    await kept.close(ID, true);
    expect(await left()).toEqual({ ended: false, names: [] });
  });

  test("says so when git cannot read the repository, and leaves its file", async () => {
    await kept.open(ID);
    writeFileSync(join(git, "config"), "[core\n");
    await kept.close(ID, false);
    expect(said).toMatch(/^pharn-loop: cannot tell whether the git settings are as this run found them.+\n$/s);
    await expect(left()).rejects.toThrow("bad config line");
    writeFileSync(join(git, "config"), `${config}[alias]\n\tx = status\n`);
    expect((await left())?.names).toEqual([ALIAS]);
  });

  test("and was not opened here leaves its file", async () => {
    await kept.open(ID);
    said = "";
    await leftSettings(dir, git, repo.env, (text) => {
      said += text;
    }).close(ID, false);
    expect(said).toContain("this run kept none");
    expect(kept.runs()).toEqual([ID]);
  });

  test("keeps what it found at first when it goes on", async () => {
    await kept.open(ID);
    repo.git("config", "alias.x", "status");
    const again = another();
    await again.open(ID);
    await again.close(ID, false);
    expect((await left())?.names).toEqual([ALIAS]);
  });
});

describe("a run that left refs holding part of its change (CORE-1611)", () => {
  /** What the driver gives of `main`, which leads to `is`. */
  const hiding = (is: string) => [{ ref: MAIN, is, name: `git ref "${MAIN}"`, says: `git ref "${MAIN}": is ${is}` }];

  test("leaves them, though no setting differs, and each counts while it is there", async () => {
    const base = repo.git("rev-parse", MAIN).trim();
    const refs = hiding(base);
    await kept.open(ID);
    expect(another().found(ID)?.refs).toEqual([]);
    await kept.close(ID, false, refs);
    expect(await left()).toEqual({ ended: true, names: [] });
    expect(another().found(ID)?.refs).toEqual(refs);
    expect(await another().refsThere(refs)).toEqual(refs);
    expect(await another().refsThere(hiding("1".repeat(40)))).toEqual([]);
  });

  test("keeps them before it has ended, for a driver killed by then, and no more once it goes on", async () => {
    const refs = hiding(repo.git("rev-parse", MAIN).trim());
    await kept.open(ID, refs);
    expect(another().found(ID)).toMatchObject({ ended: false, refs });
    await kept.open(ID);
    expect(another().found(ID)).toMatchObject({ ended: false, refs: [] });
  });

  test("stays when git could not say which they are, though no setting differs", async () => {
    await kept.open(ID);
    await kept.close(ID, false, "unreadable");
    expect(another().found(ID)).toMatchObject({ ended: true, refs: "unreadable" });
  });
});

test("all that is there is shown for a person whose run's file cannot be read, but for the samples", async () => {
  repo.git("config", "alias.x", "status");
  hook("#!/bin/sh\n");
  writeFileSync(join(git, "hooks/x.sample"), "#!/bin/sh\n");
  const all = await kept.all();
  rmSync(join(git, "hooks/x.sample"));
  expect(all).toContain(`${ALIAS}: "status" in ".git/config"`);
  expect(all.some((line) => line.startsWith(`${HOOK}: a file of 10 bytes, `))).toBe(true);
  expect(all.join("\n")).not.toContain(".sample");
});

describe("what a setting or a variable names is shown too for a person whose run's file cannot be read (CORE-1670)", () => {
  const at = (name: string): string => join(git, "named", name);
  const put = (path: string, text = "#!/bin/sh\n"): string => {
    writeFileSync(path, text, { mode: 0o755 });
    return path;
  };
  const all = (more: NodeJS.ProcessEnv = {}): Promise<string[]> =>
    leftSettings(dir, git, { ...repo.env, ...more }).all();

  beforeEach(() => mkdirSync(join(git, "named")));
  afterEach(() => {
    rmSync(join(git, "named"), { recursive: true, force: true });
    rmSync(join(git, "hooks/x.sample"), { force: true });
  });

  /** Sets `key` to what `value` gives, and adds nothing to the environment. */
  const set = (key: string, value: () => string) => (): NodeJS.ProcessEnv => {
    repo.git("config", key, value());
    return {};
  };
  const program = "a file of 10 bytes, sha256 ";
  test.each<[string, () => NodeJS.ProcessEnv, string, () => string]>([
    [
      "a program that a setting names",
      set("core.fsmonitor", () => put(at("x.sh"))),
      "file .git/named/x.sh",
      () => program,
    ],
    [
      "a program that a setting names after a command",
      set("alias.x", () => {
        put(at("x.sh"));
        return '!"$(git rev-parse --git-common-dir)/named/x.sh"';
      }),
      "file .git/named/x.sh",
      () => program,
    ],
    [
      "a hook's sample that a setting names",
      set("core.fsmonitor", () => put(join(git, "hooks/x.sample"))),
      "file .git/hooks/x.sample",
      () => program,
    ],
    [
      "the directory of hooks that a setting names",
      set("core.hooksPath", () => join(git, "named")),
      "directory .git/named",
      () => `at ${JSON.stringify(join(git, "named"))}`,
    ],
    [
      "a file that a setting includes",
      set("include.path", () => put(at("more"), "[user]\n\tname = x\n")),
      "file .git/named/more",
      () => `at ${JSON.stringify(at("more"))}`,
    ],
    [
      "a program that GIT_SSH_COMMAND names",
      () => ({ GIT_SSH_COMMAND: `${put(at("ssh"))} -v` }),
      "file .git/named/ssh",
      () => program,
    ],
    [
      "the file that GIT_CONFIG names",
      () => ({ GIT_CONFIG: put(at("tools"), "[a]\n\tb = c\n") }),
      "file .git/named/tools",
      () => "a file of 11 bytes, sha256 ",
    ],
    [
      "a program that a variable names by a path from the work tree",
      () => {
        put(at("ssh"));
        return { GIT_SSH_COMMAND: ".git/named/ssh -v" };
      },
      "file .git/named/ssh",
      () => program,
    ],
    [
      "a program that a setting names by such a path",
      set("credential.helper", () => {
        put(at("x.sh"));
        return "!.git/named/x.sh";
      }),
      "file .git/named/x.sh",
      () => program,
    ],
    [
      "a hook where a relative core.hooksPath leads into the git directory",
      set("core.hooksPath", () => {
        put(at("pre-commit"));
        return ".git/named";
      }),
      "hook .git/named/pre-commit",
      () => program,
    ],
  ])("%s", async (_, setUp, entry, shows) => {
    const [kind, path] = entry.split(" ");
    const start = `git ${kind} ${JSON.stringify(path)}: ${shows()}`;
    const lines = await all(setUp());
    expect(lines.filter((line) => line.startsWith(start))).toHaveLength(1);
    expect(lines.filter((line) => line.startsWith("git hook ") && line.includes(".sample"))).toEqual([]);
  });

  test("also where the setting names it by a path that is not there too", async () => {
    put(at("x.sh"));
    repo.git("config", "credential.helper", `!${git}/none/../named/x.sh; ${at("x.sh")}`);
    const lines = (await all()).filter((line) => line.startsWith('git file ".git/named/x.sh"'));
    expect(lines).toEqual([expect.stringMatching(/: a file of 10 bytes, /)]);
  });

  // A merge can bring what such a link leads to.
  test("and a link that leads nowhere, by its own path and with where it leads", async () => {
    symlinkSync("../../tools/x.sh", at("l.sh"));
    symlinkSync("../../later", at("dir"));
    repo.git("config", "core.fsmonitor", at("l.sh"));
    repo.git("config", "credential.helper", `${at("dir")}//x.sh --token=abc`);
    symlinkSync("../../then", at("then"));
    repo.git("config", "alias.x", `!cd ${at("then")}/ && ./x.sh`);
    const lines = (await all()).filter((line) => line.startsWith('git file ".git/named/'));
    expect(lines).toEqual([
      `git file ".git/named/dir": not there at ${JSON.stringify(`${at("dir")} -> ../../later`)}`,
      `git file ".git/named/l.sh": not there at ${JSON.stringify(`${at("l.sh")} -> ../../tools/x.sh`)}`,
      `git file ".git/named/then": not there at ${JSON.stringify(`${at("then")} -> ../../then`)}`,
    ]);
  });

  test("and such a link by the start of its name, where a command that is not shown names it", async () => {
    symlinkSync("../../later", at("my tool.sh"));
    repo.git("config", "credential.helper", `!'${at("my tool.sh")}' --token=abc`);
    const lines = (await all()).filter((line) => line.startsWith('git file ".git/named/'));
    expect(lines).toEqual([
      `git file ".git/named/my" (the rest not shown): not there at ${JSON.stringify(at("my"))} (the rest not shown) -> "../../later"`,
    ]);
  });

  test("but not a file that a setting includes and that is not there, unless it is a link that leads nowhere", async () => {
    repo.git("config", "include.path", at("more"));
    const lines = await all();
    expect(lines).toContain(`git setting "include.path": ${JSON.stringify(at("more"))} in ".git/config"`);
    expect(lines.filter((line) => /^git file .*more"/.test(line))).toEqual([]);
    symlinkSync("../../later", at("more"));
    expect(await all()).toContain(
      `git file ".git/named/more": at ${JSON.stringify(`${at("more")} -> ../../later`)}, not there`,
    );
  });

  // Root reads both all the same.
  test.skipIf(process.getuid?.() === 0).each<[string, string, () => string]>([
    ["a hooks directory below one that nobody may search", "core.hooksPath", () => join(at("closed"), "hooks")],
    ["a file below one that a setting may include", "includeIf.onbranch:x.path", () => join(at("closed"), "more")],
  ])("%s keeps the list from a person, and is named", async (_, key, path) => {
    mkdirSync(at("closed"));
    repo.git("config", key, path());
    chmodSync(at("closed"), 0o600);
    try {
      await expect(all()).rejects.toThrow(
        `${JSON.stringify(at("closed"))} is not readable (EACCES), so no change of it`,
      );
    } finally {
      chmodSync(at("closed"), 0o755);
    }
  });

  // Root searches it all the same.
  test.skipIf(process.getuid?.() === 0)(
    "a directory that nobody may search is named, and not the command",
    async () => {
      repo.git("config", "credential.helper", `${put(at("x.sh"))} --token=abc`);
      chmodSync(join(git, "named"), 0o600);
      try {
        const why = await all().then(String, (error: Error) => error.message);
        const named = JSON.stringify(join(git, "named"));
        expect(why).toContain(`git file ${named} is not readable (EACCES), so no change of it would show`);
        expect(why).not.toContain("token");
      } finally {
        chmodSync(join(git, "named"), 0o755);
      }
    },
  );

  // The whole command counts as a file too, for a program that no shell starts, and its name would show the argument.
  test("but not a file that is not there, whose name can be a command with a secret in it", async () => {
    const command = `${put(at("x.sh"))} --token=abc`;
    repo.git("config", "core.fsmonitor", command);
    const lines = await all({ GIT_SSH_COMMAND: command });
    expect(lines).toContain('git setting "core.fsmonitor": (value not shown) in ".git/config"');
    expect(lines.join("\n")).not.toContain("token=abc");
  });

  test("but not the command of a person's own configuration, only the program in it", async () => {
    const own = join(repo.stateHome, "gitconfig");
    writeFileSync(own, `[credential]\n\thelper = ${put(at("x.sh"))} --token=abc\n`);
    const lines = await all({ GIT_CONFIG_GLOBAL: own });
    expect(lines.filter((line) => line.includes("named"))).toEqual([
      expect.stringMatching(/^git file "\.git\/named\/x\.sh": a file of 10 bytes, /),
    ]);
    expect(lines.join("\n")).not.toContain("token=abc");
  });

  test("and a file that has the name of such a command, without its argument", async () => {
    const command = `${put(at("x.sh"))} --token=abc`;
    repo.git("config", "credential.helper", command);
    put(command);
    const lines = await all();
    expect(lines.filter((line) => line.startsWith("git file ") && line.includes("named"))).toEqual([
      expect.stringMatching(/^git file "\.git\/named\/x\.sh": a file of 10 bytes, /),
      expect.stringMatching(/^git file "\.git\/named\/x\.sh" \(the rest not shown\): a file of 10 bytes, /),
    ]);
    expect(lines.join("\n")).not.toContain("token=abc");
  });

  test("but not what the work tree holds, where a path from there names it", async () => {
    const [husky, tools] = [join(repo.dir, "husky"), join(repo.dir, "tools")];
    for (const top of [husky, tools]) mkdirSync(top);
    try {
      put(join(husky, "pre-commit"));
      put(join(tools, "x.sh"));
      repo.git("config", "core.hooksPath", "husky");
      repo.git("config", "alias.x", "!sh tools/x.sh");
      const lines = await all();
      expect(lines.filter((line) => /^git (?:file|hook|directory) .*(?:husky|tools)/.test(line))).toEqual([]);
      expect(lines).toContain('git setting "core.hookspath": "husky" in ".git/config"');
      expect(lines).toContain(`${ALIAS}: "!sh tools/x.sh" in ".git/config"`);
    } finally {
      for (const top of [husky, tools]) rmSync(top, { recursive: true, force: true });
    }
  });

  test("but not another worktree, or a setting that stops nothing", async () => {
    const other = join(repo.stateHome, "other");
    repo.git("worktree", "add", "--quiet", "--detach", other);
    try {
      const lines = await all();
      expect(lines).not.toEqual([]);
      expect(lines.filter((line) => /^git (?:worktree |setting "user\.name")/.test(line))).toEqual([]);
    } finally {
      repo.git("worktree", "remove", "--force", other);
    }
  });
});

test("the place is the same for a path that the file system takes for the same", () => {
  const other = join(repo.dir, ".GIT");
  if (!existsSync(other)) return;
  expect(keptDir(repo.home, other)).toBe(keptDir(repo.home, git));
});

describe("the directory", () => {
  test("lists the runs oldest first, and nothing else", async () => {
    expect(kept.runs()).toEqual([]);
    await kept.open(LATER);
    await kept.open(ID);
    for (const name of [`${ID}.json`, "x.git-settings.json"]) writeFileSync(join(dir, name), "{}");
    expect(kept.runs()).toEqual([ID, LATER]);
    kept.drop(ID);
    expect(kept.runs()).toEqual([LATER]);
    expect(leftSettings(join(dir, `${ID}.json`, "seals"), git, repo.env).runs()).toEqual([]);
  });

  test("that nobody may list is not taken for an empty one", async () => {
    await kept.open(ID);
    chmodSync(dir, 0o311);
    try {
      // Root lists it all the same.
      if (process.getuid?.() === 0) expect(kept.runs()).toEqual([ID]);
      else expect(() => kept.runs()).toThrow("EACCES");
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  test("takes a run's id alone", async () => {
    await expect(kept.open("../x")).rejects.toThrow("not a run id");
  });

  // One with nothing of `.git/info/exclude`, which would show that as new though nobody touched it (CORE-1621).
  test("does not compare a file that a pharn-loop before this one wrote", async () => {
    await kept.open(ID);
    const { before } = JSON.parse(readFileSync(file, "utf8"));
    expect(Object.keys(before)).toContain('git file ".git/info/exclude"');
    delete before['git file ".git/info/exclude"'];
    writeFileSync(file, JSON.stringify({ version: KEPT_VERSION - 1, run: ID, ended: true, before, refs: [] }));
    const why = `is not one this pharn-loop writes: version is ${KEPT_VERSION - 1}, not ${KEPT_VERSION}`;
    expect(() => another().found(ID)).toThrow(new RegExp(`${why}$`));
  });

  const other = { version: KEPT_VERSION, run: ID, ended: true, before: {}, refs: [] };
  const ref = { ref: MAIN, is: "1".repeat(40), name: "x", says: "x" };
  test.each<[string, () => void, RegExp]>([
    ["of another version", () => writeFileSync(file, JSON.stringify({ ...other, version: 1 })), /not one this/],
    ["with no word of the refs", () => writeFileSync(file, JSON.stringify({ ...other, refs: null })), /not one this/],
    ...[null, { ...ref, says: "" }, { ...ref, ref: "a\nb" }, { ...ref, is: "main" }].map(
      (wrong): [string, () => void, RegExp] => [
        `with ${JSON.stringify(wrong)} for a ref`,
        () => writeFileSync(file, JSON.stringify({ ...other, refs: [wrong] })),
        /not one this/,
      ],
    ),
    ["of another run", () => writeFileSync(file, JSON.stringify({ ...other, run: LATER })), /not one this/],
    [
      "that says not how it ended",
      () => writeFileSync(file, JSON.stringify({ ...other, ended: null })),
      /not one this/,
    ],
    ["with other settings", () => writeFileSync(file, JSON.stringify({ ...other, before: { x: {} } })), /not one this/],
    ["that is no JSON", () => writeFileSync(file, "{"), /not one this/],
    ["that is a link", () => symlinkSync("/dev/null", file), /is a symbolic link/],
    ["that is a pipe", () => execFileSync("mkfifo", [file]), /is not a regular file/],
    ["that is a directory", () => mkdirSync(join(file, "x"), { recursive: true }), /is not a regular file/],
  ])("refuses a file %s, and drops it", async (_, puts, says) => {
    mkdirSync(dir, { recursive: true });
    puts();
    expect(() => another().found(ID)).toThrow(says);
    await expect(another().open(ID)).rejects.toThrow(says);
    another().drop(ID);
    expect(kept.runs()).toEqual([]);
  });
});
