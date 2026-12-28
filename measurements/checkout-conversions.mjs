// Measures how a run ends on a project whose checkout git converts through its configuration (CORE-1369, CORE-1370,
// docs/LIMITS.md): Git LFS installed with --local, git-crypt, another encrypting filter, line-end settings and
// attributes no commit holds. Run `pnpm build`, then `node measurements/checkout-conversions.mjs`.
//
// Each row is a repository in a temporary directory with a home of its own and one whole run in it, by the command line
// of dist/, with a command as the agent and a pharn-guard that passes every check (test/support/fake-pharn-guard.mjs):
// what is measured is which files the gate gets and what the squash holds. The filters are stand-ins
// (test/support/fake-lfs.mjs, fake-crypt.mjs); rows R1 to R10 run the real git-lfs and git-crypt, and are skipped where
// they are not installed. It prints the table of checkout-conversions.md, and exits 1 when a row differs from that
// file's last column, or no row has an id given. Row ids given as arguments (`L1 X2`) run alone. `--dist <dir>` runs another build, such as main's,
// and compares nothing. Rows run one at a time.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const support = join(dirname(here), "test", "support");
const args = process.argv.slice(2);
const distAt = args.indexOf("--dist");
const dist = distAt === -1 ? join(dirname(here), "dist") : resolve(args.splice(distAt, 2)[1] ?? "");
const { main } = await import(pathToFileURL(join(dist, "cli.js")).href);

const LCOV = "TN:\nSF:code.txt\nDA:1,1\nLF:1\nLH:1\nend_of_record\n";
const CHANGE = "printf 'changed\\n' > code.txt";
const SECRET = { "secret.txt": "plain\n" };
const READS_SECRET = "grep -qx plain secret.txt";
const TOUCH = "touch -t 203001010000 secret.txt";
const quoted = (...parts) => parts.map((part) => `'${part.replaceAll("'", "'\\''")}'`).join(" ");

/** A filter's settings by name: its clean and smudge commands, both required. */
const filter = (name, clean, smudge) => ({
  [`filter.${name}.clean`]: clean,
  [`filter.${name}.smudge`]: smudge,
  [`filter.${name}.required`]: "true",
});
/** A stand-in under the program's own name, since a run takes only the commands git-lfs and git-crypt write themselves. */
const standIn = (top, name, script, rest) => {
  const path = join(top, "bin", name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\nexec ${quoted(process.execPath, join(support, script))} ${rest}\n`, { mode: 0o755 });
  return `"${path}"`;
};
const lfs = (top) => {
  const program = standIn(top, "git-lfs", "fake-lfs.mjs", `"$1" ${quoted(join(top, "lfs"))}`);
  return filter("lfs", `${program} clean -- %f`, `${program} smudge -- %f`);
};
const gitCrypt = (top) => {
  const program = standIn(top, "git-crypt", "fake-crypt.mjs", '"$@"');
  return filter("git-crypt", `${program} clean`, `${program} smudge`);
};
/** An encrypting filter that finds its key from any worktree. */
const crypt = (top) => {
  const program = `GIT_DIR=${quoted(join(top, "repo", ".git"))} ${quoted(process.execPath, join(support, "fake-crypt.mjs"))}`;
  return filter("crypt", `${program} clean`, `${program} smudge`);
};

const LFS = { local: lfs, attributes: "*.bin filter=lfs -text\n", files: { "data.bin": "content\n" } };
const GIT_CRYPT = { local: gitCrypt, attributes: "secret.txt filter=git-crypt\n", files: SECRET };
const CRYPT = { local: crypt, attributes: "secret.txt filter=crypt\n", files: SECRET };

const TWO_TURNS = `if [ -e "$HOME/turn" ]; then rm -f bad; ${CHANGE}; else touch "$HOME/turn" bad; fi`;
const unsets = (name) =>
  `git config --unset filter.${name}.clean; git config filter.${name}.required false; ${TOUCH}; ${CHANGE}`;
const NO_FILTER = "a turn that writes `secret.txt -filter` in `.git/info/attributes`";
const TURNS_OFF = `d=$(git rev-parse --git-common-dir); mkdir -p "$d/info"; echo 'secret.txt -filter' > "$d/info/attributes"; ${TOUCH}; ${CHANGE}`;

const OUTPUT = "code\noutput\n";
const WRITES_OUTPUT = "printf 'code\\noutput\\n' > a.ipynb";
/** A filter as nbstripout's that runs a script of the repository, and another one beside it (CORE-1604). */
const SCRIPT = {
  local: () => ({ "filter.strip.clean": "sh strip.sh", "filter.other.clean": "sed '/output/d'" }),
  attributes: "*.ipynb filter=strip\n",
  files: { "a.ipynb": "code\n", "strip.sh": "sed '/output/d'\n" },
};
const CHECKS_OUT = "git -c protocol.file.allow=always submodule update --init";
/** A submodule whose own next commit holds a notebook with its output, and a person's filter that takes it out (CORE-1604). */
const SUBMODULE = {
  global: () => ({ "filter.strip.clean": "sed '/output/d'" }),
  lib: [{ ".gitattributes": "*.ipynb filter=strip\n", "a.ipynb": "code\n" }, { "a.ipynb": OUTPUT }],
  setup: CHECKS_OUT,
};

const UNLOCKS = 'git-crypt unlock "$HOME/key"';
const INITS = "git config filter.git-crypt.smudge || git-crypt init";
/** A base that holds the secret in plaintext, though it gives it git-crypt, and a setup command that unlocks (CORE-1620). */
const PLAIN_SECRET = {
  needs: ["git-crypt"],
  exportsKey: true,
  attributes: "secret.txt filter=git-crypt diff=git-crypt\n",
  files: SECRET,
  setup: `git config filter.git-crypt.smudge || ${UNLOCKS}`,
};

const ROWS = [
  { id: "L1", what: "Git LFS in the repository's configuration", ...LFS, gate: "grep -qx content data.bin" },
  {
    id: "L2",
    what: "the same, a turn that changes the file in Git LFS",
    ...LFS,
    gate: "! grep -q version data.bin",
    agent: `echo other > data.bin; ${CHANGE}`,
  },
  { id: "G1", what: "git-crypt, as `git-crypt unlock` sets it up", ...GIT_CRYPT, gate: READS_SECRET },
  {
    id: "G2",
    what: "the same, a turn that edits the secret",
    ...GIT_CRYPT,
    gate: "! grep -aq GITCRYPT secret.txt",
    agent: `echo edited > secret.txt; ${CHANGE}`,
  },
  {
    id: "G3",
    what: "the same, two agent turns",
    ...GIT_CRYPT,
    gate: "test ! -e bad",
    agent: TWO_TURNS,
  },
  { id: "G4", what: "the same, a turn that unsets the clean filter", ...GIT_CRYPT, agent: unsets("git-crypt") },
  { id: "G5", what: `the same, ${NO_FILTER}`, ...GIT_CRYPT, agent: TURNS_OFF },
  { id: "G6", what: "the same, a turn that changes nothing", ...GIT_CRYPT, agent: "true" },
  { id: "X1", what: "another encrypting filter in the repository's configuration", ...CRYPT, gate: READS_SECRET },
  { id: "X2", what: "the same, two agent turns", ...CRYPT, gate: "test ! -e bad", agent: TWO_TURNS },
  { id: "X3", what: "the same, a turn that unsets the clean filter", ...CRYPT, agent: unsets("crypt") },
  { id: "X4", what: `the same, ${NO_FILTER}`, ...CRYPT, agent: TURNS_OFF },
  { id: "X5", what: "the same, a turn that changes nothing", ...CRYPT, agent: "true" },
  {
    id: "X6",
    what: "the same filter in the global configuration",
    ...CRYPT,
    local: undefined,
    global: crypt,
    gate: READS_SECRET,
  },
  { id: "E1", what: "`core.autocrlf=true`", local: () => ({ "core.autocrlf": "true" }) },
  { id: "E2", what: "`core.autocrlf=input`", local: () => ({ "core.autocrlf": "input" }) },
  {
    id: "E3",
    what: "`core.eol=crlf`, `* text=auto` committed",
    local: () => ({ "core.eol": "crlf" }),
    attributes: "* text=auto\n",
  },
  {
    id: "A1",
    what: "`*.bat text eol=crlf` in `.git/info/attributes`",
    info: "*.bat text eol=crlf\n",
    files: { "x.bat": "a\nb\n" },
  },
  {
    id: "A2",
    what: "a filter that only cleans, as nbstripout's, a turn that edits its file",
    local: () => ({ "filter.strip.clean": "sed '/output/d'", "filter.strip.smudge": "cat" }),
    attributes: "*.ipynb filter=strip\n",
    files: { "a.ipynb": "code\n" },
    agent: `printf 'code\\noutput\\n' > a.ipynb; ${CHANGE}`,
  },
  {
    id: "A4",
    what: "the same filter in the global configuration",
    global: () => ({ "filter.strip.clean": "sed '/output/d'", "filter.strip.smudge": "cat" }),
    attributes: "*.ipynb filter=strip\n",
    files: { "a.ipynb": "code\n" },
    agent: `printf 'code\\noutput\\n' > a.ipynb; ${CHANGE}`,
  },
  {
    id: "A5",
    what: "the filter of A2, a base that holds a file it would change, a turn that changes nothing",
    local: () => ({ "filter.strip.clean": "sed '/output/d'", "filter.strip.smudge": "cat" }),
    files: { "a.ipynb": "code\noutput\n" },
    later: { ".gitattributes": "*.ipynb filter=strip\n" },
    agent: "touch -t 202001010000 a.ipynb",
  },
  {
    id: "A3",
    what: "a file committed with CRLF line ends before `* text` was",
    files: { "crlf.txt": "a\r\nb\r\n" },
    later: { ".gitattributes": "* text\n" },
  },
  {
    id: "R1",
    what: "real Git LFS, `git lfs install --local`",
    needs: ["git-lfs", ["git", "lfs", "install", "--local"]],
    ...LFS,
    local: undefined,
    gate: "grep -qx content data.bin",
  },
  {
    id: "R2",
    what: "real git-crypt, `git-crypt init`",
    needs: ["git-crypt", ["git-crypt", "init"]],
    ...GIT_CRYPT,
    local: undefined,
    gate: READS_SECRET,
  },
  {
    id: "R3",
    what: "real git-crypt, a secret the base holds in plaintext, a setup command that unlocks once, a turn that changes nothing",
    ...PLAIN_SECRET,
    agent: "true",
  },
  {
    id: "R4",
    what: "the same, a turn that only has git encrypt the secret, and commits",
    ...PLAIN_SECRET,
    agent: "git add --renormalize . && git commit --quiet --message secret",
  },
  { id: "R5", what: "the same, a turn that changes the code", ...PLAIN_SECRET },
  { id: "R6", what: "the same, a gate that reads the secret", ...PLAIN_SECRET, gate: READS_SECRET },
  { id: "R7", what: "R5, with `git-crypt unlock` alone as the setup command", ...PLAIN_SECRET, setup: UNLOCKS },
  {
    id: "R8",
    what: "R5, with git-crypt unlocked in the checkout before `run`, and no setup command",
    ...PLAIN_SECRET,
    setup: undefined,
    before: UNLOCKS,
  },
  {
    id: "R9",
    what: "R5, with `git-crypt init`, once, as the setup command, then `pharn-loop clean`",
    ...PLAIN_SECRET,
    exportsKey: false,
    setup: INITS,
    cleans: true,
  },
  {
    id: "R10",
    what: "the same, with `git-crypt export-key` in the run's worktree before `clean`",
    ...PLAIN_SECRET,
    exportsKey: false,
    setup: INITS,
    saves: 'git-crypt export-key "$HOME/saved"',
    cleans: true,
  },
  {
    id: "F1",
    what: "a filter as A2's that runs a script of the repository, a turn that has the script print what it reads",
    ...SCRIPT,
    agent: `echo cat > strip.sh; ${WRITES_OUTPUT}; ${CHANGE}`,
  },
  {
    id: "F2",
    what: "the same, a turn that has the script take out more",
    ...SCRIPT,
    agent: `echo "sed '/output/d; /count/d'" > strip.sh; ${WRITES_OUTPUT}; ${CHANGE}`,
  },
  {
    id: "F3",
    what: "the same, a turn that takes the rule out of `.gitattributes`",
    ...SCRIPT,
    agent: `: > .gitattributes; ${WRITES_OUTPUT}; ${CHANGE}`,
  },
  {
    id: "F4",
    what: "the same, a turn that gives the file another filter in `.gitattributes`",
    ...SCRIPT,
    agent: `echo '*.ipynb filter=other' > .gitattributes; ${WRITES_OUTPUT}; ${CHANGE}`,
  },
  {
    id: "F5",
    what: "git-crypt, a turn that takes the rule out of `.gitattributes` and edits the secret",
    ...GIT_CRYPT,
    agent: `: > .gitattributes; echo edited > secret.txt; ${CHANGE}`,
  },
  {
    id: "S1",
    what: "a submodule, a turn that commits a notebook there with the filter off",
    ...SUBMODULE,
    agent: `${CHECKS_OUT} && cd lib && ${WRITES_OUTPUT} && git -c filter.strip.clean= commit --quiet --all --message notebook; cd ..; ${CHANGE}`,
  },
  {
    id: "S2",
    what: "the same, a turn that moves the submodule to its project's own next commit, which holds the same notebook",
    ...SUBMODULE,
    agent: `${CHECKS_OUT} && git -C lib checkout --quiet origin/next; ${CHANGE}`,
  },
];

/** What the squash or the last commit holds of `path`, against the base's blob. `git` runs in the run's worktree, which has the key. */
function held(git, path, base, tip) {
  const blob = (commit) => git("cat-file", "blob", `${commit}:${path}`);
  const text = blob(tip);
  if (text === blob(base)) return "as the base";
  if (path.endsWith(".ipynb")) return text === OUTPUT ? "**with its output**" : "without its output";
  if (!text.startsWith("\0GITCRYPT\0")) return text.startsWith("version ") ? "a new pointer" : "**in plaintext**";
  // Decrypted once by the filter: encrypted text again is a file encrypted twice.
  const once = git("cat-file", "--filters", `${tip}:${path}`);
  return once.startsWith("\0GITCRYPT\0") ? "**encrypted twice**" : "encrypted anew";
}

/** The git-crypt keys under `top`, wherever they are. */
const keysUnder = (top) => readdirSync(top, { recursive: true }).filter((name) => /git-crypt\/keys\/./.test(name));

/** What is left to decrypt `path` on `branch` with, after `pharn-loop clean`: a key file under `top`, or the one saved before. */
function keyAfterClean(top, dir, env, branch, path) {
  const saved = join(top, "saved");
  if (!existsSync(saved)) {
    const keys = keysUnder(top);
    return keys.length === 0 ? "no key left" : `a key left at ${keys.join(", ")}`;
  }
  const clone = join(top, "clone");
  execFileSync("git", ["clone", "--quiet", "--branch", branch, dir, clone], { env, stdio: "ignore" });
  execFileSync("git-crypt", ["unlock", saved], { cwd: clone, env, stdio: "ignore" });
  const text = readFileSync(join(clone, path), "latin1");
  return text === SECRET[path] ? "the exported key decrypts it" : "the exported key does not decrypt it";
}

/** Why `run` refused, by what it says; any other refusal, such as of a busy lock, is printed as it is and matches no row. */
const REFUSALS = [
  [/filter \S+ failed/, "the filter fails"],
  [/a run takes only what Git LFS and git-crypt convert/, "no round runs its filter"],
  [/git would record .* otherwise than the base holds/, "git would record the file otherwise"],
  [/git wrote .* otherwise than the commit holds/, "its `.gitattributes` do not convert the file"],
];

async function measure(row) {
  if (row.needs !== undefined && spawnSync("sh", ["-c", `command -v ${row.needs[0]}`]).status !== 0) {
    return `skipped: ${row.needs[0]} is not installed`;
  }
  const top = mkdtempSync(join(tmpdir(), "pharn-loop-conversions-"));
  try {
    const dir = join(top, "repo");
    mkdirSync(dir);
    const env = {
      PATH: process.env.PATH,
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      HOME: top,
      XDG_STATE_HOME: join(top, "state"),
      GIT_CONFIG_GLOBAL: join(top, "gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
    };
    writeFileSync(env.GIT_CONFIG_GLOBAL, "[user]\n\tname = measurement\n\temail = measurement@example.invalid\n");
    const gitIn =
      (cwd) =>
      (...call) =>
        execFileSync("git", call, { cwd, env, encoding: "latin1", stdio: ["ignore", "pipe", "ignore"] });
    const git = gitIn(dir);
    git("init", "--quiet");
    if (row.lib !== undefined) {
      const lib = gitIn(join(top, "lib"));
      git("init", "--quiet", "--initial-branch=main", join(top, "lib"));
      for (const [at, files] of row.lib.entries()) {
        if (at === 1) lib("checkout", "--quiet", "-b", "next");
        for (const [path, text] of Object.entries(files)) writeFileSync(join(top, "lib", path), text);
        lib("add", "--all");
        lib("commit", "--quiet", "--message", "lib");
      }
      lib("checkout", "--quiet", "main");
      git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", join(top, "lib"), "lib");
    }
    mkdirSync(join(dir, ".git", "git-crypt", "keys"), { recursive: true });
    if (row.needs === undefined) writeFileSync(join(dir, ".git", "git-crypt", "keys", "default"), "key\n");
    else rmSync(join(dir, ".git", "git-crypt"), { recursive: true });
    if (row.needs?.[1] !== undefined)
      execFileSync(row.needs[1][0], row.needs[1].slice(1), { cwd: dir, env, stdio: "ignore" });
    if (row.exportsKey === true) {
      git("init", "--quiet", join(top, "other"));
      execFileSync("sh", ["-c", 'git-crypt init && git-crypt export-key "$HOME/key"'], {
        cwd: join(top, "other"),
        env,
        stdio: "ignore",
      });
    }
    const settings = Object.entries(row.local?.(top) ?? {});
    const filters = settings.filter(([key]) => key.startsWith("filter."));
    for (const [key, value] of filters) git("config", key, value);
    for (const [key, value] of Object.entries(row.global?.(top) ?? {})) git("config", "--global", key, value);
    const commit = (files) => {
      for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text);
      git("add", ...Object.keys(files));
      git("commit", "--quiet", "--message", "base");
    };
    const attributes = row.attributes === undefined ? {} : { ".gitattributes": row.attributes };
    commit({ ".gitignore": "coverage.info\n", "fixture.lcov": LCOV, "code.txt": "ok\n", ...attributes, ...row.files });
    if (row.later !== undefined) commit(row.later);
    for (const [key, value] of settings.filter(([key]) => !key.startsWith("filter."))) git("config", key, value);
    if (row.info !== undefined) {
      mkdirSync(join(dir, ".git", "info"), { recursive: true });
      writeFileSync(join(dir, ".git", "info", "attributes"), row.info);
    }
    if (row.before !== undefined) execFileSync("sh", ["-c", row.before], { cwd: dir, env, stdio: "ignore" });
    let said = "";
    const io = { stdout: () => {}, stderr: (text) => (said += text) };
    const gate = `${row.gate ?? "true"} && cp fixture.lcov coverage.info`;
    const command = ["run", "Change the code", "--agent-command", row.agent ?? CHANGE, "--gate", gate];
    command.push("--coverage", "coverage.info", "--test-first", "never", "--max-iter", "2", "--accept-host-execution");
    if (row.setup !== undefined) command.push("--setup", row.setup);
    const pharnGuard = [process.execPath, join(support, "fake-pharn-guard.mjs")];
    await main(command, io, { cwd: dir, env, pharnGuard, home: top, stdin: Readable.from([]) });
    const runs = join(dir, ".git", "pharn-loop", "runs");
    const id = (existsSync(runs) ? readdirSync(runs) : []).find((name) => existsSync(join(runs, name, "state.json")));
    if (id === undefined) {
      const branches = git("branch", "--list", "pharn-loop/*").trim();
      const [, why = said.trim()] = REFUSALS.find(([text]) => text.test(said)) ?? [];
      return `refused at \`run\`${branches === "" ? "" : ", branch left"}: ${why}`;
    }
    const state = JSON.parse(readFileSync(join(runs, id, "state.json"), "utf8"));
    const red = state.steps.filter(({ kind, exitCode }) => kind === "gate" && exitCode !== 0).length;
    const { stop, cause } = state.stop;
    const ended = stop === "green" ? "green" : `${stop} (${cause})`;
    const [file] = Object.keys(row.files ?? {});
    const filtered = row.attributes?.includes("filter=") === true && file !== undefined;
    const tip = state.squash ?? state.steps.at(-1).commit;
    let holds = filtered && stop === "green" ? `, \`${file}\` ${held(gitIn(state.root), file, state.base, tip)}` : "";
    if (row.lib !== undefined && stop === "green") {
      const at = (commit) => gitIn(state.root)("rev-parse", `${commit}:lib`).trim();
      const inLib = held(gitIn(join(state.root, "lib")), "a.ipynb", at(state.base), at(tip));
      holds = `, \`lib/a.ipynb\` ${inLib}`;
    }
    let left = "";
    if (row.cleans === true) {
      if (row.saves !== undefined) execFileSync("sh", ["-c", row.saves], { cwd: state.root, env, stdio: "ignore" });
      const keys = keysUnder(top).length;
      if (keys !== 1) return `${ended}, ${keys} keys before \`clean\``;
      const exit = await main(["clean", id], io, { cwd: dir, env, home: top, stdin: Readable.from([]) });
      left = exit === 0 ? `, ${keyAfterClean(top, dir, env, state.branch, file)}` : `, clean exited ${exit}`;
    }
    return `${ended}${red > 0 ? `, ${red} red gate ${red === 1 ? "round" : "rounds"}` : ""}${holds}${left}`;
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
}

const unknownIds = args.filter((arg) => !ROWS.some(({ id }) => id === arg));
if (unknownIds.length > 0) {
  console.error(`no row has the id ${unknownIds.join(", ")}: the rows are ${ROWS.map(({ id }) => id).join(", ")}`);
  process.exit(1);
}
const recorded = existsSync(join(here, "checkout-conversions.md"))
  ? readFileSync(join(here, "checkout-conversions.md"), "utf8").split("\n")
  : [];
const wrong = [];
for (const row of args.length === 0 ? ROWS : ROWS.filter(({ id }) => args.includes(id))) {
  const result = await measure(row);
  console.log(`| ${row.id} | ${row.what} | ${result} |`);
  if (distAt !== -1 || result.startsWith("skipped: ")) continue;
  const line = recorded.find((text) => text.startsWith(`| ${row.id} |`));
  if (line?.endsWith(`| ${result} |`) !== true) wrong.push(row.id);
}
if (wrong.length > 0) {
  console.error(`checkout-conversions.md records another result for: ${wrong.join(", ")}`);
  process.exit(1);
}
