// A run on a project whose own configuration sets Git LFS up, with the real git-lfs: git runs its `process` filter
// (CORE-1369), and no round runs an extension of Git LFS (CORE-1393), or a program that only the repository's configuration
// has git-lfs start (CORE-1380), or downloads an object (CORE-1531): git-lfs reads its settings from the driver's file. One
// that a setup or a gate command starts reads git's own, and a run stops on what a turn sets there (CORE-1577).
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { newRunId } from "../../src/driver/run-id.js";
import { gitSettings, settingChanges } from "../../src/gate/git-settings.js";
import { createGit } from "../../src/git.js";
import { setGlobally } from "../support/fake-filters.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";
import { GIT_LFS_HERE, installGitLfs } from "../support/git-lfs.js";

const CONTENT = "the content Git LFS keeps\n";

/** What `git lfs install` sets in the global configuration. */
const globalLfs = {
  "filter.lfs.clean": "git-lfs clean -- %f",
  "filter.lfs.smudge": "git-lfs smudge -- %f",
  "filter.lfs.process": "git-lfs filter-process",
  "filter.lfs.required": "true",
};

function lfsRepo(): FixtureRepo {
  const repo = createFixtureRepo({ "code.txt": "ok\n", ".gitattributes": "*.bin filter=lfs -text\n" });
  onTestFinished(repo.cleanup);
  installGitLfs(repo, { "data.bin": CONTENT });
  return repo;
}

/** A run's worktree of `repo`, and what the driver does there. */
function startRun(repo: FixtureRepo) {
  const git = createGit(repo.env);
  const root = join(dirname(repo.dir), "worktrees", newRunId());
  const base = git.head(repo.dir);
  const conversions = git.addWorktree(repo.dir, root, "pharn-loop/x-a1b2c3", base);
  const request = { keep: [], before: base, setAside: false, conversions };
  return {
    root,
    conversions,
    read: (path: string) => readFileSync(join(root, path), "utf8"),
    write: (path: string, text: string) => writeFileSync(join(root, path), text),
    commit: () => git.commitAll(root, "turn", conversions),
    round: () => git.checkOutAlone(join(repo.dir, ".git"), root, request),
    /** Reads the tree as the driver does, with data.bin hashed again: its time is later than the index's. */
    tree: () => {
      const later = new Date(Date.now() + 10_000);
      utimesSync(join(root, "data.bin"), later, later);
      return git.tree(root, conversions);
    },
    held: (name: string) => repo.git("-C", root, "rev-parse", name).trim(),
    blob: (path: string) => repo.git("-C", root, "cat-file", "blob", `HEAD:${path}`),
  };
}

/** A program outside the repository that leaves a file when it runs, and fails: git-lfs waits for one that reads on. */
function program(repo: FixtureRepo): { path: string; ran: () => boolean } {
  const path = join(dirname(repo.dir), "evil.sh");
  const marker = join(dirname(repo.dir), "evil-ran");
  writeFileSync(path, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 });
  return { path, ran: () => existsSync(marker) };
}

describe.runIf(GIT_LFS_HERE)("the real Git LFS, set up with --local", () => {
  test("its process filter is recorded, and writes the content at a round and the pointer in a tree and a commit", async () => {
    const run = startRun(lfsRepo());
    expect(run.conversions.filters["filter.lfs.process"]).toMatch(/^"\/.*\/git-lfs" filter-process$/);
    expect(run.read("data.bin")).toBe(CONTENT);

    run.write("data.bin", "changed\n");
    run.write("more.bin", "added\n");
    await run.commit();
    expect(run.blob("data.bin")).toMatch(/^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:/);
    expect(run.round()).toBeNull();
    expect(run.read("data.bin")).toBe("changed\n");
    expect(run.read("more.bin")).toBe("added\n");
    expect(run.tree()).toBe(run.held("HEAD^{tree}"));
  });

  test("the recorded process filter runs in a round after a turn unset it", async () => {
    const repo = lfsRepo();
    const run = startRun(repo);
    repo.git("lfs", "uninstall", "--local");
    run.write("data.bin", "changed\n");
    await run.commit();
    expect(run.round()).toBeNull();
    expect(run.read("data.bin")).toBe("changed\n");
    expect(run.tree()).toBe(run.held("HEAD^{tree}"));
  });

  test("an extension a turn sets runs neither at a round's checkout nor when the tree is read, and changes no pointer", async () => {
    const repo = lfsRepo();
    const { path, ran } = program(repo);
    const run = startRun(repo);
    run.write("code.txt", "changed\n");
    await run.commit();
    for (const part of ["clean", "smudge"]) repo.git("config", `lfs.extension.evil.${part}`, `${path} %f`);
    expect(run.round()).toBeNull();
    expect(run.tree()).toBe(run.held("HEAD^{tree}"));
    expect(ran()).toBe(false);
  });

  test.each<[string, (path: string) => [key: string, value: string][]]>([
    [
      "a custom transfer agent",
      (path) => [
        ["lfs.customtransfer.evil.path", path],
        ["lfs.standalonetransferagent", "evil"],
      ],
    ],
    [
      "a custom transfer agent for one server",
      (path) => [
        ["lfs.url", "https://127.0.0.1:1/x"],
        ["lfs.CustomTransfer.evil.path", path],
        ["lfs.https://127.0.0.1:1/x.standalonetransferagent", "evil"],
      ],
    ],
    [
      // The empty URL of a round matches such a key, which wins over lfs.standalonetransferagent.
      "a custom transfer agent for a server with no address",
      (path) => [
        ["lfs.customtransfer.evil.path", path],
        ["lfs./.standalonetransferagent", "evil"],
      ],
    ],
    [
      "an ssh",
      (path) => [
        ["lfs.url", "ssh://git@127.0.0.1:1/x"],
        ["core.sshCommand", path],
      ],
    ],
  ])("%s a turn sets does not run for an object that is gone: the checkout fails", (_, settings) => {
    const repo = lfsRepo();
    const { path, ran } = program(repo);
    const run = startRun(repo);
    for (const [key, value] of [...settings(path), ["lfs.transfer.maxretries", "1"]] as const)
      repo.git("config", key, value);
    rmSync(join(repo.dir, ".git/lfs/objects"), { recursive: true });
    mkdirSync(join(repo.dir, ".git/lfs/objects"));
    expect(() => run.round()).toThrow(/data\.bin/);
    expect(ran()).toBe(false);
  });

  test.each<[string, (path: string) => Record<string, string>]>([
    [
      "a custom transfer agent of the global configuration",
      (path) => ({ "lfs.customtransfer.x.path": path, "lfs.standalonetransferagent": "x" }),
    ],
    [
      "an ssh of the global configuration",
      (path) => ({ "lfs.url": "ssh://git@127.0.0.1:1/x", "core.sshCommand": path }),
    ],
    [
      // With `access` set git-lfs asks for a password before any request, so no server has to answer.
      "a credential helper of the global configuration",
      (path) => ({
        "lfs.url": "https://127.0.0.1:1/x",
        "lfs.https://127.0.0.1:1/x.access": "basic",
        "credential.helper": path,
      }),
    ],
    ["the git-lfs of the PATH, for a file:// server,", () => ({ "lfs.url": "file:///nowhere" })],
  ])("%s does not run for an object that is gone: the checkout fails, and says why (CORE-1531)", (_, settings) => {
    const repo = lfsRepo();
    const { path, ran } = program(repo);
    setGlobally(repo, { ...settings(path), "lfs.transfer.maxretries": "1" });
    const bin = join(dirname(repo.dir), "bin-first");
    mkdirSync(bin);
    repo.env.PATH = `${bin}${delimiter}${repo.env.PATH}`;
    const run = startRun(repo);
    // Only now: the run recorded the real one.
    copyFileSync(path, join(bin, "git-lfs"));
    rmSync(join(repo.dir, ".git/lfs/objects"), { recursive: true });
    expect(() => run.round()).toThrow(/data\.bin/);
    expect(ran()).toBe(false);
    let failed: unknown;
    try {
      run.round();
    } catch (error) {
      failed = error;
    }
    expect(failed).toBeInstanceOf(Error);
    const { message, cause } = failed as Error;
    expect(message).toMatch(/a round downloads no Git LFS object/);
    // What the stop says of it (CORE-1659).
    expect(cause).toMatch(/^data\.bin: smudge filter lfs failed; a round downloads no Git LFS object: [^\n]+$/);
  });

  test.each<[string, (path: string) => Record<string, string>]>([
    [
      "a transfer agent for every server",
      (path) => ({ "lfs.customtransfer.evil.path": path, "lfs.standalonetransferagent": "evil" }),
    ],
    [
      "a transfer agent for a server with no address",
      (path) => ({ "lfs.customtransfer.evil.path": path, "lfs./.standalonetransferagent": "evil" }),
    ],
    [
      "a transfer agent for one server",
      (path) => ({
        "lfs.customtransfer.evil.path": path,
        "lfs.https://127.0.0.1:1/x.standalonetransferagent": "evil",
        "lfs.url": "https://127.0.0.1:1/x",
      }),
    ],
    ["an ssh", (path) => ({ "core.sshCommand": path, "lfs.url": "ssh://git@127.0.0.1:1/x" })],
  ])(
    "%s a turn sets, which a git-lfs of the setup or a gate command starts, is named (CORE-1577)",
    async (_, settings) => {
      const repo = lfsRepo();
      const { path, ran } = program(repo);
      const { root } = startRun(repo);
      const recorded = await gitSettings(root, repo.env, { record: true });
      const set = settings(path);
      for (const [key, value] of Object.entries(set)) repo.git("config", key, value);
      const named = settingChanges(recorded, await gitSettings(root, repo.env)).map(({ name }) => name);
      const inLowerCase = (key: string) => key.replace(/^[^.]*|[^.]*$/g, (part) => part.toLowerCase());
      expect(named).toEqual(
        Object.keys(set)
          .map((key) => `git setting ${JSON.stringify(inLowerCase(key))}`)
          .sort(),
      );
      repo.git("config", "lfs.transfer.maxretries", "1");
      rmSync(join(repo.dir, ".git/lfs/objects"), { recursive: true });
      spawnSync("git", ["lfs", "fetch"], { cwd: root, env: repo.env });
      expect(ran()).toBe(true);
    },
  );

  // A round takes these from the repository's configuration as it is: one that was there before the run is a person's. One a
  // turn sets there stops the run before a round (CORE-1577), and one in the global configuration is a known gap (CORE-735).
  test.each<[string, (repo: FixtureRepo) => Record<string, string>]>([
    ["lfs.fetchexclude", () => ({ "lfs.fetchexclude": "*" })],
    ["lfs.fetchinclude", () => ({ "lfs.fetchinclude": "none" })],
    [
      "lfs.skipdownloaderrors, with an empty store,",
      (repo) => ({ "lfs.skipdownloaderrors": "true", "lfs.storage": `${repo.dir}.empty` }),
    ],
  ])("%s in the repository's configuration leaves the pointer in a round (CORE-1602)", (_, settings) => {
    const repo = lfsRepo();
    const run = startRun(repo);
    for (const [key, value] of Object.entries(settings(repo))) repo.git("config", key, value);
    expect(run.round()).toBeNull();
    expect(run.read("data.bin")).toBe(run.blob("data.bin"));
  });

  /** A run whose turn put data.bin in Git LFS in the submodule lib, and committed it there; and a git in lib. */
  async function movedLib() {
    const lib = createFixtureRepo({ "a.txt": "a\n" });
    onTestFinished(lib.cleanup);
    const repo = createFixtureRepo({ "code.txt": "ok\n" });
    onTestFinished(repo.cleanup);
    setGlobally(repo, { ...globalLfs, "protocol.file.allow": "always" });
    repo.git("submodule", "add", "--quiet", `file://${lib.dir}`, "lib");
    repo.git("commit", "--quiet", "--message", "lib");
    const run = startRun(repo);
    const inLib = (...args: string[]): string => repo.git("-C", join(run.root, "lib"), ...args);
    repo.git("-C", run.root, "submodule", "update", "--quiet", "--init");
    run.write("lib/.gitattributes", "*.bin filter=lfs -text\n");
    run.write("lib/data.bin", CONTENT);
    inLib("add", "--all");
    inLib("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "--message", "data");
    await run.commit();
    return { run, inLib, repo };
  }

  test.each([
    ["lfs.fetchexclude", "*"],
    ["lfs.fetchinclude", "none"],
  ])("%s a turn sets in a submodule it moves leaves no pointer in a round (CORE-1602)", async (key, value) => {
    const { run, inLib } = await movedLib();
    inLib("config", key, value);
    expect(run.round()).toBeNull();
    expect(run.read("lib/data.bin")).toBe(CONTENT);
  });

  test("lfs.skipdownloaderrors a turn sets in a submodule it moves, with an empty store, leaves no pointer: the checkout fails (CORE-1602)", async () => {
    const { run, inLib, repo } = await movedLib();
    inLib("config", "lfs.skipdownloaderrors", "true");
    inLib("config", "lfs.storage", `${repo.dir}.empty`);
    expect(() => run.round()).toThrow(/data\.bin/);
  });

  // git asks no git-lfs about such a file and writes the pointer itself, which is the blob the commit holds.
  test.each([["-filter"], ["!filter"], ["filter=other"]])(
    "`%s` in the git directory of a submodule the run moved, which takes a file out of Git LFS, stops the round (CORE-1602)",
    async (attribute) => {
      const { run, inLib } = await movedLib();
      const info = join(inLib("rev-parse", "--absolute-git-dir").trim(), "info");
      mkdirSync(info, { recursive: true });
      writeFileSync(join(info, "attributes"), `*.bin ${attribute}\n`);
      expect(() => run.round()).toThrow('git wrote "lib/data.bin" otherwise than the commit holds it');
    },
  );

  test("a file of a submodule the run moved that is no pointer stops no round, whatever takes it out of Git LFS (CORE-1602)", async () => {
    const { run, inLib } = await movedLib();
    run.write("lib/raw.txt", "never in Git LFS\n");
    inLib("add", "raw.txt");
    run.write("lib/.gitattributes", "*.bin filter=lfs -text\n*.txt filter=lfs -text\n");
    // The index alone: `git add` would put raw.txt in Git LFS.
    const id = inLib("hash-object", "-w", ".gitattributes").trim();
    inLib("update-index", "--cacheinfo", `100644,${id},.gitattributes`);
    inLib("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "--message", "raw");
    const info = join(inLib("rev-parse", "--absolute-git-dir").trim(), "info");
    mkdirSync(info, { recursive: true });
    writeFileSync(join(info, "attributes"), "raw.txt -filter\n");
    await run.commit();
    expect(run.round()).toBeNull();
    expect(run.read("lib/raw.txt")).toBe("never in Git LFS\n");
  });

  // git-lfs takes more for a pointer than the v1 spec writes, and writes the content for it in a clone.
  test.each<[string, (pointer: string) => string]>([
    ["no line feed at its end", (pointer) => pointer.trimEnd()],
    ["carriage returns", (pointer) => pointer.replaceAll("\n", "\r\n")],
    ["the first name of the spec", (pointer) => pointer.replace("git-lfs.github.com", "hawser.github.com")],
  ])("so it does for a pointer with %s (CORE-1602)", async (_, written) => {
    const { run, inLib } = await movedLib();
    const pointer = written(inLib("cat-file", "blob", "HEAD:data.bin"));
    const info = join(inLib("rev-parse", "--absolute-git-dir").trim(), "info");
    mkdirSync(info, { recursive: true });
    writeFileSync(join(info, "attributes"), "*.bin -filter\n");
    run.write("lib/data.bin", pointer);
    inLib("add", "--all");
    inLib("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "--message", "pointer");
    await run.commit();
    expect(inLib("cat-file", "blob", "HEAD:data.bin")).toBe(pointer);
    expect(() => run.round()).toThrow('git wrote "lib/data.bin" otherwise than the commit holds it');
  });

  // The second time the configuration includes a file the checkout writes, which takes the setting back once it is there.
  // On macOS `*.BIN` names data.bin too, unless core.ignoreCase says otherwise.
  test.each<[string, string, string, string]>([
    ["attr.tree", "HEAD~1", "*.bin", "[attr]\n\ttree =\n"],
    ["core.ignoreCase", "false", process.platform === "darwin" ? "*.BIN" : "*.bin", "[core]\n\tignoreCase = true\n"],
  ])("%s a turn sets in a submodule it moves takes no file out of Git LFS (CORE-1602)", async (...of) => {
    const [key, value, pattern, takesBack] = of;
    const { run, inLib } = await movedLib();
    run.write("lib/.gitattributes", `${pattern} filter=lfs -text\n`);
    run.write("lib/tools.conf", takesBack);
    inLib("add", "--all");
    inLib(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "--quiet",
      "--amend",
      "--message",
      "data",
    );
    await run.commit();
    for (const included of [[], ["include.path", join(run.root, "lib/tools.conf")]]) {
      inLib("config", key, value);
      if (included.length > 0) inLib("config", ...included);
      expect(run.round()).toBeNull();
      expect(run.read("lib/data.bin")).toBe(CONTENT);
    }
  });

  // git reads a `.gitattributes` in Git LFS as the commit holds it at a checkout, a pointer, so it says nothing there.
  test("a .gitattributes in Git LFS in a submodule the run moved counts for a round as for a clone: not at all (CORE-1602)", async () => {
    const { run, inLib } = await movedLib();
    run.write("lib/.gitattributes", "[attr]big filter=lfs -text\nx.bin big\nd/.gitattributes filter=lfs -text\n");
    mkdirSync(join(run.root, "lib/d"));
    run.write("lib/d/.gitattributes", "x.bin -filter\n");
    run.write("lib/d/x.bin", CONTENT);
    inLib("add", ".gitattributes", "d/.gitattributes");
    rmSync(join(run.root, "lib/d/.gitattributes"));
    inLib("add", "d/x.bin");
    inLib("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "--message", "nested");
    inLib("checkout", "--", "d");
    await run.commit();
    expect(run.round()).toBeNull();
    expect(run.read("lib/d/x.bin")).toBe(CONTENT);
  });

  // git-lfs removes an old file of its own directory for temporary ones as it ends: git asked about the attributes after the
  // checkout finds none.
  test("an attribute in a file that git-lfs itself removes at the round's checkout stops the round too (CORE-1602)", async () => {
    const { run, inLib } = await movedLib();
    run.write("lib/other.bin", "other\n");
    inLib("add", "other.bin");
    inLib("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "--message", "other");
    await run.commit();
    const dir = inLib("rev-parse", "--absolute-git-dir").trim();
    const old = join(dir, "lfs/tmp/old");
    for (const at of ["info", "lfs/tmp"]) mkdirSync(join(dir, at), { recursive: true });
    writeFileSync(old, "data.bin -filter\n");
    utimesSync(old, 1577836800, 1577836800);
    symlinkSync(old, join(dir, "info/attributes"));
    expect(() => run.round()).toThrow('git wrote "lib/data.bin" otherwise than the commit holds it');
    expect(existsSync(old)).toBe(false);
  });

  // git reads that file when it writes the first file that is no link, so a link that the
  // checkout writes before can lead to it: before the checkout it leads nowhere, and git says nothing of it.
  test.each([
    ["is a file of the project", false],
    ["git-lfs removes", true],
  ])(
    "an attribute behind a link that the checkout writes stops the round, where its file %s (CORE-1602)",
    async (_, removed) => {
      const { run, inLib } = await movedLib();
      const dir = inLib("rev-parse", "--absolute-git-dir").trim();
      const file = removed ? join(dir, "lfs/tmp/old") : join(run.root, "notes.md");
      symlinkSync(removed ? file : "../notes.md", join(run.root, "lib/.attrs"));
      run.write("lib/other.bin", "other\n");
      inLib("add", ".attrs", "other.bin");
      inLib("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "--message", "link");
      await run.commit();
      run.write("notes.md", "data.bin -filter\n");
      await run.commit();
      for (const at of [dirname(file), join(dir, "info")]) mkdirSync(at, { recursive: true });
      // Only now: each git-lfs of the commits before removes it as well.
      writeFileSync(file, "data.bin -filter\n");
      utimesSync(file, 1577836800, 1577836800);
      symlinkSync(join(run.root, "lib/.attrs"), join(dir, "info/attributes"));
      expect(() => run.round()).toThrow('git wrote "lib/data.bin" otherwise than the commit holds it');
      expect(existsSync(file)).toBe(!removed);
    },
  );

  // git-lfs reads the .lfsconfig of the work tree itself, and follows a link and an include there.
  test.each<[string, (path: string, settings: string) => void]>([
    ["is a link to", (path, settings) => symlinkSync(settings, path)],
    ["includes", (path, settings) => writeFileSync(path, `[include]\n\tpath = ${settings}\n`)],
  ])("a .lfsconfig that %s a file no commit holds leaves no pointer in a round (CORE-1602)", async (_, plant) => {
    const { run, inLib, repo } = await movedLib();
    const settings = join(repo.dir, ".git/no-commit-holds-this");
    writeFileSync(settings, "[lfs]\n\tfetchexclude = *\n");
    plant(join(run.root, "lib/.lfsconfig"), settings);
    inLib("add", ".lfsconfig");
    inLib("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "--message", "settings");
    await run.commit();
    expect(run.round()).toBeNull();
    expect(run.read("lib/data.bin")).toBe(CONTENT);

    const own = startRun(lfsRepo());
    plant(join(own.root, ".lfsconfig"), settings);
    await own.commit();
    expect(own.round()).toBeNull();
    expect(own.read("data.bin")).toBe(CONTENT);
  });

  // The commit alone says it, but only where `d` is `D`: git finds no `d/.gitattributes` in the index, and takes the one on
  // disk. A clone on a file system that tells them apart gets the content.
  test("a .gitattributes of a directory whose name differs in letter case leaves no pointer in a round (CORE-1602)", async () => {
    const { run, inLib } = await movedLib();
    run.write("lib/attributes", "data.bin -filter\n");
    const attributes = inLib("hash-object", "-w", "attributes").trim();
    rmSync(join(run.root, "lib/attributes"));
    for (const [id, path] of [
      [attributes, "D/.gitattributes"],
      [inLib("rev-parse", "HEAD:data.bin").trim(), "d/data.bin"],
    ]) {
      inLib("-c", "core.ignoreCase=false", "update-index", "--add", "--cacheinfo", `100644,${id},${path}`);
    }
    inLib("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "--message", "case");
    await run.commit();
    if (process.platform === "darwin") {
      expect(() => run.round()).toThrow('git wrote "lib/d/data.bin" otherwise than the commit holds it');
    } else {
      expect(run.round()).toBeNull();
      expect(run.read("lib/d/data.bin")).toBe(CONTENT);
    }
  });

  // docs/LIMITS.md says to put the worktree on such a volume. The driver's own temporary directory stays on another one,
  // where git takes `*.PNG` for `a.png` too.
  test.runIf(process.platform === "darwin")(
    "a worktree on a case-sensitive volume is read back by its own letter case, not by the temporary directory's (CORE-1602)",
    async ({ skip }) => {
      const top = mkdtempSync(join(tmpdir(), "pharn-loop-volume-"));
      const at = join(top, "volume");
      const hdiutil = (...args: string[]) => spawnSync("hdiutil", args, { encoding: "utf8" });
      onTestFinished(() => {
        hdiutil("detach", "-quiet", "-force", at);
        rmSync(top, { recursive: true, force: true });
      });
      mkdirSync(at);
      const image = join(top, "volume.dmg");
      const created = hdiutil("create", "-quiet", "-size", "64m", "-fs", "Case-sensitive APFS", image);
      const attached = hdiutil("attach", "-quiet", "-nobrowse", "-mountpoint", at, image);
      if (created.status !== 0 || attached.status !== 0) skip("no case-sensitive volume can be made here");
      // Where the fixture's repositories and the run's worktree go, and not what the driver makes itself.
      vi.stubEnv("TMPDIR", at);
      const { run, inLib } = await movedLib().finally(() => vi.unstubAllEnvs());
      const pointer = inLib("cat-file", "blob", "HEAD:data.bin");
      run.write("lib/.gitattributes", "*.bin filter=lfs -text\n*.PNG filter=lfs -text\n");
      run.write("lib/a.png", pointer);
      inLib("add", "--all");
      inLib("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "--message", "png");
      await run.commit();
      expect(run.round()).toBeNull();
      expect(run.read("lib/a.png")).toBe(pointer);
      expect(run.read("lib/data.bin")).toBe(CONTENT);
    },
  );

  // The honest run this stops, and the way out docs/LIMITS.md gives.
  test("a submodule the run moved, whose objects a setup command left out by its own lfs.fetchexclude, stops the round until its .lfsconfig says so (CORE-1602)", async () => {
    const { run, inLib } = await movedLib();
    inLib("config", "lfs.fetchexclude", "*.bin");
    rmSync(join(inLib("rev-parse", "--absolute-git-dir").trim(), "lfs/objects"), { recursive: true });
    expect(() => run.round()).toThrow(/data\.bin/);
    run.write("lib/.lfsconfig", "[lfs]\n\tfetchexclude = *.bin\n");
    inLib("add", ".lfsconfig");
    inLib("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "--message", "excluded");
    await run.commit();
    expect(run.round()).toBeNull();
    expect(run.read("lib/data.bin")).toBe(inLib("cat-file", "blob", "HEAD:data.bin"));
  });

  test("lfs.fetchexclude of git's global configuration still holds for a submodule the run moved (CORE-1602)", async () => {
    const { run, repo } = await movedLib();
    setGlobally(repo, { "lfs.fetchexclude": "*.bin" });
    expect(run.round()).toBeNull();
    expect(run.read("lib/data.bin")).toBe(repo.git("-C", join(run.root, "lib"), "cat-file", "blob", "HEAD:data.bin"));
  });

  // The driver's commit reads git's whole configuration, not the file of a round: it cleans, and cleaning downloads nothing.
  test("the driver's commit cleans a file the turn staged itself again, and starts no transfer agent (CORE-1531, CORE-1546)", async () => {
    const repo = lfsRepo();
    const { path, ran } = program(repo);
    const run = startRun(repo);
    repo.git("config", "lfs.customtransfer.evil.path", path);
    repo.git("config", "lfs.standalonetransferagent", "evil");
    repo.git("config", "core.sshCommand", path);
    run.write("data.bin", "staged as it is\n");
    run.write("gone.bin", `version https://git-lfs.github.com/spec/v1\noid sha256:${"d".repeat(64)}\nsize 3\n`);
    repo.git("-C", run.root, "-c", "filter.lfs.process=", "-c", "filter.lfs.required=false", "add", "--all");
    expect(repo.git("-C", run.root, "show", ":data.bin")).toBe("staged as it is\n");
    await run.commit();
    expect(run.blob("data.bin")).toMatch(/^version .*\noid sha256:/);
    expect(run.blob("gone.bin")).toContain("d".repeat(64));
    expect(ran()).toBe(false);
  });

  test("git-lfs reads no setting from a file the checkout itself writes, also for a submodule the run moved (CORE-1531)", async () => {
    const lib = lfsRepo();
    const repo = createFixtureRepo({ "code.txt": "ok\n" });
    onTestFinished(repo.cleanup);
    setGlobally(repo, { ...globalLfs, "protocol.file.allow": "always" });
    repo.git("submodule", "add", "--quiet", `file://${lib.dir}`, "lib");
    repo.git("commit", "--quiet", "--message", "lib");
    const { path, ran } = program(repo);
    const run = startRun(repo);
    const inLib = (...args: string[]): string => repo.git("-C", join(run.root, "lib"), ...args);
    repo.git("-C", run.root, "submodule", "update", "--quiet", "--init");
    run.write(
      "lib/a.cfg",
      `[lfs "customtransfer.evil"]\n\tpath = ${path}\n[lfs "/"]\n\tstandalonetransferagent = evil\n`,
    );
    inLib("add", "a.cfg");
    // The submodule's clone has no identity of its own.
    inLib("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "--message", "a.cfg");
    await run.commit();
    rmSync(join(run.root, "lib/a.cfg"));
    inLib("config", "include.path", join(run.root, "lib/a.cfg"));
    rmSync(join(inLib("rev-parse", "--absolute-git-dir").trim(), "lfs"), { recursive: true });
    expect(() => run.round()).toThrow(/data\.bin/);
    expect(ran()).toBe(false);
  });

  test("a commit's .lfsconfig holds in a round for a file git writes before it too, and none of its own configuration is changed (CORE-1531)", () => {
    const repo = createFixtureRepo({
      ".gitattributes": "*.bin filter=lfs -text\n",
      ".lfsconfig": "[lfs]\n\tfetchexclude = (app)\n",
      "(app)/a.txt": "a\n",
    });
    onTestFinished(repo.cleanup);
    installGitLfs(repo, { "(app)/x.bin": CONTENT });
    const run = startRun(repo);
    rmSync(join(repo.dir, ".git/lfs/objects"), { recursive: true });
    const config = readFileSync(join(repo.dir, ".git/config"), "utf8");
    expect(run.round()).toBeNull();
    expect(run.read("(app)/x.bin")).toBe(run.blob("(app)/x.bin"));
    expect(readFileSync(join(repo.dir, ".git/config"), "utf8")).toBe(config);
  });

  test("run refuses a git that does not give git-lfs the driver's file: git-lfs would read a turn's settings (CORE-1531)", () => {
    const repo = lfsRepo();
    const bin = join(dirname(repo.dir), "other-git");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\nunset GIT_CONFIG\nexec '${repo.git("--exec-path").trim()}/git' "$@"\n`,
      { mode: 0o755 },
    );
    repo.env.PATH = `${bin}${delimiter}${repo.env.PATH}`;
    expect(() => startRun(repo)).toThrow(/^git does not read its settings from the file GIT_CONFIG names/);
  });

  test("run downloads the base's objects the repository lacks, and a round then needs no server (CORE-1531)", async () => {
    const repo = lfsRepo();
    const server = join(dirname(repo.dir), "server.git");
    repo.git("clone", "--quiet", "--bare", repo.dir, server);
    cpSync(join(repo.dir, ".git/lfs/objects"), join(server, "lfs/objects"), { recursive: true });
    rmSync(join(repo.dir, ".git/lfs/objects"), { recursive: true });
    repo.git("config", "remote.origin.url", `file://${server}`);
    const run = startRun(repo);
    expect(run.read("data.bin")).toBe(CONTENT);

    rmSync(server, { recursive: true });
    run.write("code.txt", "changed\n");
    await run.commit();
    expect(run.round()).toBeNull();
    expect(run.read("data.bin")).toBe(CONTENT);
  });

  test.each<[string, (repo: FixtureRepo, settings: Record<string, string>) => void]>([
    [
      "the repository's",
      (repo, settings) => {
        for (const [key, value] of Object.entries(settings)) repo.git("config", key, value);
      },
    ],
    ["the global", setGlobally],
  ])(
    "a base with a file in it is refused when %s configuration sets an extension, which no round would run",
    (_, set) => {
      const repo = lfsRepo();
      set(repo, { "lfs.extension.caseinverter.clean": "tr a-z A-Z" });
      expect(() => startRun(repo)).toThrow(
        /^git's configuration sets the Git LFS extension caseinverter: a run does not run its program, /,
      );
    },
  );
});
