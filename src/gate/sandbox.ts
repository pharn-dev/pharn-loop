import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CONFIG_PATH } from "../config.js";
import type { FileStats } from "../driver/ports.js";
import type { GateSandbox, SandboxKind } from "../driver/state.js";
import { findOnPath, isRunnableOutsideRuns, pathBytes } from "../git.js";
import { escapeControlCharacters, shown } from "../text.js";
import { directoriesOf } from "./writes.js";

// The gate's sandbox (CORE-1352). A test can rename the directory of the code under test away, load fixed code from a new
// one at the same path, and rename the original back; when it then makes and removes a file in it, the directory's times
// are those an honest temporary file leaves, and when it moves a directory above the work tree, nothing in the work tree
// changes at all. No stat, inode or copy tells either from honest work (measurements/gate-directory-moves.md). So each gate
// command runs where it cannot rename or remove the directories that hold the files git does not ignore, the root of the
// work tree, or any directory above the root up to `/`, nor mount anything over one, which would load fixed code from the
// same path and move nothing (CORE-1392). Nothing else changes: files are written, renamed and removed as before, and new
// directories are made and removed.
//
// - macOS: `sandbox-exec` with a profile that allows everything but `file-write-unlink` and `file-mount` on those
//   directories, by their real paths. The kernel checks the directory itself, not the path the command named, so a rename
//   through another path, in another case or by an atomic swap is refused too (measured). The disk arbitration service,
//   which mounts a disk image for `hdiutil` outside the sandbox, asks whether the command's profile allows the mount, so
//   it is refused by any of those paths as well (measured). The profile groups the paths into regular expressions that
//   share their common prefix, which compiles several times faster than one rule per path and up to about 7,700
//   directories.
// - Linux: bubblewrap, which binds each of those directories onto itself in a mount namespace of the command's own: a
//   mount point cannot be renamed (EBUSY). The rest of the file system is the host's, bound whole. The process group and
//   the process ids stay the host's, so the driver still kills what a command leaves running. A file renamed from one of
//   those directories into another, or into one from anywhere else, crosses mount points: EXDEV. The command can make no
//   user namespace, where it could mount over them: nothing it starts can apply a bubblewrap sandbox of its own.
//
// Neither limits what the command reads or writes otherwise, or the network: `--sandbox` (CORE-735) is that. A process
// the command has a service outside the sandbox start (launchd, systemd, a container daemon) is not held. docs/LIMITS.md
// says what the sandbox costs honest commands and what it needs.

/** Where the system looks for a program when there is no PATH, as `execvp` does. */
const NO_PATH_SEARCH = "/bin:/usr/bin";

/** Where macOS keeps `sandbox-exec`. */
export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/**
 * The most directories a gate command's sandbox of each kind pins, the root and those above it included
 * (measurements/gate-directory-moves.md). On macOS what compiles depends on the names too: the profile of paths that share
 * long prefixes compiles up to about 7,700 directories, that of directories with 12-character names not at 4,000. So
 * `run` compiles the base's own profile (profileProblem), and a command whose sandbox does not start stops the run
 * (`started`). bubblewrap takes at most 9,000 arguments, three for each directory, and its start grows with the square of
 * their number: about 3 s at 1,000 and 10 s at 2,000 on a GitHub-hosted runner.
 */
export const MAX_PINNED_DIRECTORIES: Readonly<Record<SandboxKind, number>> = { "sandbox-exec": 5000, bwrap: 2900 };

/** The longest regular expression, in bytes, one rule of the profile holds: `sandbox-exec` reads no string past 1,023. */
const REGEX_BYTES = 1000;

/**
 * What the profile denies on each directory it pins: renaming or removing it, and mounting over it. One rule denies both,
 * so the second costs no time, and as many directories compile (measured).
 */
const DENIED = "file-write-unlink file-mount";

/**
 * bubblewrap's options, from 0.8.0 on, that keep the command from making a user namespace, and with it a mount namespace
 * where it could mount over a directory it cannot move. The first is only implied when bubblewrap is not run as root.
 */
const NO_NAMESPACES = ["--unshare-user", "--disable-userns"] as const;

/** How long the probe of a sandbox may take. */
const PROBE_TIMEOUT_MS = 30_000;

/** What a sandbox kind is called in what the driver prints. */
export function sandboxName(kind: SandboxKind): string {
  return kind === "bwrap" ? "bubblewrap" : "sandbox-exec";
}

/**
 * The sandbox the gate commands run in on `platform`, or why there is none: `sandbox-exec` on macOS, bubblewrap (`bwrap`)
 * from the PATH of `env` on Linux, or `/bin` and `/usr/bin` when it has none, outside every run's worktree and the
 * repository, where an agent turn can write one (CORE-1599).
 */
export function findSandbox(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): GateSandbox | { problem: string } {
  if (platform === "darwin") {
    return isRunnableOutsideRuns(SANDBOX_EXEC)
      ? { kind: "sandbox-exec", program: SANDBOX_EXEC }
      : { problem: `${SANDBOX_EXEC} is not a program this user can run` };
  }
  if (platform === "linux") {
    // With no PATH, where the system looks for a program then: a run started with none finds its git there too.
    const { program, passedOver } = findOnPath("bwrap", env.PATH === undefined ? { PATH: NO_PATH_SEARCH } : env);
    if (program !== null) return { kind: "bwrap", program };
    return {
      problem:
        passedOver === null
          ? "bubblewrap (bwrap) is not on the PATH"
          : `the bubblewrap (bwrap) on the PATH, ${escapeControlCharacters(passedOver)}`,
    };
  }
  return { problem: `the gate's sandbox runs on macOS and Linux only, not on ${platform}` };
}

/**
 * Why `sandbox` cannot start a command here, or null when it can: its program is still one this user can run, outside
 * every run's worktree, and a probe in it exits 0. The probe pins `dir`, a directory that exists, as a gate command's
 * sandbox pins the work tree's.
 */
export function sandboxProblem(sandbox: GateSandbox, dir: string): string | null {
  if (!isRunnableOutsideRuns(sandbox.program)) {
    return `${JSON.stringify(sandbox.program)} is no longer a program this user can run`;
  }
  // A profile that denies something, as the gate's does: inside another sandbox, sandbox-exec applies a profile only when
  // it is the one already applied (measured), and one that allows everything may be.
  const profile = `(version 1)\n(allow default)\n(deny ${DENIED} (literal ${sbplString(dir)}))\n`;
  const args =
    sandbox.kind === "sandbox-exec"
      ? ["-p", profile, "/usr/bin/true"]
      : [...NO_NAMESPACES, "--dev-bind", "/", "/", "--bind", dir, dir, "--cap-drop", "ALL", "--", "/bin/sh", "-c", ":"];
  const probe = spawnSync(sandbox.program, args, {
    encoding: "utf8",
    stdio: ["ignore", "ignore", "pipe"],
    timeout: PROBE_TIMEOUT_MS,
  });
  if (probe.status === 0) return null;
  const name = sandboxName(sandbox.kind);
  if (probe.error !== undefined) return `${name} could not be started: ${escapeControlCharacters(probe.error.message)}`;
  const said = probe.stderr.trim().split("\n")[0] ?? "";
  const how = probe.status === null ? `was killed by ${probe.signal}` : `exited ${probe.status}`;
  // sandbox-exec cannot apply a profile inside another sandbox, such as an agent's: it exits 71 (measured).
  const nested = sandbox.kind === "sandbox-exec" && probe.status === 71 ? ", as it does inside another sandbox" : "";
  return `${name} ${how}${nested}${said === "" ? "" : `: ${shown(said)}`}`;
}

/**
 * Why `kind` of sandbox cannot pin the directories of a run whose base holds `count`, the root and the `above` directories
 * above it aside, or null when it can.
 */
export function directoryCountProblem(kind: SandboxKind, count: number, above: number): string | null {
  const total = count + 1 + above;
  const most = MAX_PINNED_DIRECTORIES[kind];
  return total > most
    ? `${sandboxName(kind)} pins at most ${most} directories, and the base holds ${total} with the root and those above it`
    : null;
}

/** How many directories are above `dir`, an absolute path that need not be there yet, `/` left out. */
export function directoriesAbove(dir: string): number {
  return ancestors(resolve(dir)).length;
}

/**
 * Why sandbox-exec cannot apply the profile that pins `dirs`, absolute real paths that need not be there yet, or null when
 * it can; null for bubblewrap, whose limit is the count alone (directoryCountProblem). Whether a profile compiles depends
 * on the paths, not only on how many there are (MAX_PINNED_DIRECTORIES), so `run` compiles the one of the base's
 * directories under the run's worktree before it makes anything.
 */
export function profileProblem(sandbox: GateSandbox, dirs: readonly string[]): string | null {
  if (sandbox.kind !== "sandbox-exec") return null;
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-sandbox-"));
  try {
    const file = join(dir, "profile.sb");
    writeFileSync(file, sandboxProfile(dirs), { mode: 0o600 });
    const probe = spawnSync(sandbox.program, ["-f", file, "/usr/bin/true"], {
      encoding: "utf8",
      stdio: ["ignore", "ignore", "pipe"],
      timeout: PROBE_TIMEOUT_MS,
    });
    if (probe.status === 0) return null;
    const how =
      probe.error !== undefined
        ? `could not be started: ${escapeControlCharacters(probe.error.message)}`
        : probe.status === null
          ? `was killed by ${probe.signal}`
          : `exited ${probe.status}`;
    const said = (probe.stderr ?? "").trim().split("\n")[0] ?? "";
    return (
      `sandbox-exec ${how} on the profile that pins the ${dirs.length} directories of the base, its root and those ` +
      `above it${said === "" ? "" : `: ${shown(said)}`}`
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The paths a gate command in `root`, a real path, pins when the work tree holds `dirs`: those above it, it, and each. */
export function pinnedPaths(root: string, dirs: readonly string[]): string[] {
  return [...ancestors(root), root, ...dirs.map((dir) => `${root}/${dir}`)];
}

/** What `run` advises when the gate's sandbox cannot start on `platform`. */
function platformFix(platform: NodeJS.Platform): string {
  if (platform === "linux") {
    return (
      "install bubblewrap 0.8.0 or later and let it create unprivileged user namespaces: on Ubuntu 24.04, on a host " +
      "you keep, load the AppArmor profile bwrap-userns-restrict of the apparmor-profiles package (docs/LIMITS.md), and only " +
      "on a throwaway CI runner lift the restriction for every program with " +
      "sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0; in a container, bubblewrap needs a seccomp profile " +
      "that allows them and a /proc/sys it can write (docs/LIMITS.md)"
    );
  }
  return platform === "darwin"
    ? "start pharn-loop outside any other sandbox, such as an agent's"
    : "run it on macOS or Linux";
}

/**
 * What `run`, `resume` and `answer` say when the gate's sandbox cannot start: the problem, the fix, when there is one
 * other than the opt-out, and the opt-out, which is a person's to take: it lowers the gate, and the text may reach an
 * agent that started the run, as the skill `init` installs does.
 */
export function sandboxRefusal(
  problem: string,
  platform: NodeJS.Platform = process.platform,
  fix: string | null = platformFix(platform),
): string {
  return (
    `the gate's sandbox cannot start: ${problem}. ${fix === null ? "" : `To run, ${fix}. `}A person, not an agent, ` +
    `may instead set "gateSandbox": false in ${CONFIG_PATH} at the base commit, which lets a gate command move the ` +
    "work tree's directories away and back, or mount other code over them, unseen"
  );
}

/**
 * A command made to run in the gate's sandbox; whether the sandbox started it, which is known once the process has ended;
 * and what removes the file that tells the sandbox what to pin.
 */
export type Sandboxed =
  { argv: [string, ...string[]]; started: () => boolean; remove: () => void } | { spawnError: string };

/**
 * `argv`, a command to run in `cwd`, made to run in `sandbox`, which pins the directories `pinned` names, the root and
 * every directory above it. What it pins is written to a file in a new directory of its own, which `remove` deletes once
 * the command has ended. The first process in the sandbox makes a file there before it runs the command, so `started`
 * tells a sandbox that could not start the command, such as a profile sandbox-exec cannot compile or a bind bubblewrap
 * cannot make, from a command that failed: both exit with a code other than 0. A spawn error when a directory cannot be
 * read, or when there are more than MAX_PINNED_DIRECTORIES of its kind: the command does not start.
 */
export function sandboxed(
  sandbox: GateSandbox,
  request: { cwd: string; pinned: FileStats; argv: readonly [string, ...string[]] },
): Sandboxed {
  let dirs: Buffer[];
  try {
    dirs = pinnedDirectories(request.cwd, request.pinned);
  } catch (error) {
    return { spawnError: `the gate's sandbox cannot read a directory it pins: ${messageOf(error)}` };
  }
  const most = MAX_PINNED_DIRECTORIES[sandbox.kind];
  if (dirs.length > most) {
    return {
      spawnError:
        `the gate's sandbox pins at most ${most} directories, and this command needs ${dirs.length}; ` +
        `set "gateSandbox": false in ${CONFIG_PATH} at the base commit to run without it`,
    };
  }
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-sandbox-"));
  const remove = () => rmSync(dir, { recursive: true, force: true });
  const marker = join(dir, "started");
  const started = () => existsSync(marker);
  const command = markedArgv(marker, request.argv);
  try {
    if (sandbox.kind === "sandbox-exec") {
      const file = join(dir, "profile.sb");
      writeFileSync(file, sandboxProfile(dirs.map((path) => path.toString("utf8"))), { mode: 0o600 });
      return { argv: [sandbox.program, "-f", file, ...command], started, remove };
    }
    const file = join(dir, "arguments");
    writeFileSync(file, bwrapArguments(dirs, realpathSync.native(request.cwd)), { mode: 0o600 });
    return { argv: [...bwrapArgv(sandbox.program, file), ...command], started, remove };
  } catch (error) {
    remove();
    return { spawnError: `the gate's sandbox cannot be set up: ${messageOf(error)}` };
  }
}

/**
 * The real paths of the directories a gate command in `cwd` may not rename, remove or mount over: every directory above
 * the root, `/` left out, the root, and each directory `pinned` names that is there, as bytes, since a name may not be
 * UTF-8. Each once, those above first: bubblewrap binds a directory onto itself only after the one that holds it.
 */
export function pinnedDirectories(cwd: string, pinned: FileStats): Buffer[] {
  const root = realpathSync.native(cwd);
  const seen = new Set<string>();
  const dirs: Buffer[] = [];
  const add = (path: Buffer) => {
    const key = path.toString("latin1");
    if (seen.has(key)) return;
    seen.add(key);
    dirs.push(path);
  };
  for (const path of [...ancestors(root), root]) add(Buffer.from(path));
  const rootBytes = Buffer.from(`${root}/`);
  for (const directory of directoriesOf(pinned)) {
    if (directory === "./") continue;
    const path = Buffer.concat([rootBytes, pathBytes(directory.slice(0, -1))]);
    try {
      add(realpathSync.native(path, { encoding: "buffer" }));
    } catch (error) {
      // Gone, or a file now: nothing there to pin. The command's writes are named as written all the same.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
  }
  const depth = (path: Buffer) => path.filter((byte) => byte === 0x2f).length;
  return dirs.sort((a, b) => depth(a) - depth(b) || Buffer.compare(a, b));
}

/** Each directory above `dir`, an absolute path, up to `/` left out: the nearest last. */
function ancestors(dir: string): string[] {
  const above: string[] = [];
  for (let up = dirname(dir); up !== dirname(up); up = dirname(up)) above.unshift(up);
  return above;
}

/**
 * The `sandbox-exec` profile that allows everything but renaming, removing or mounting over `dirs`, each an absolute real
 * path. The paths go in sorted, as regular expressions of at most REGEX_BYTES that share their common prefix; a path too
 * long for one goes in as a literal.
 */
export function sandboxProfile(dirs: readonly string[]): string {
  const rules: string[] = [];
  let group: string[] = [];
  let prefix = "";
  const flush = () => {
    if (group.length === 1) rules.push(`(literal ${sbplString(group[0] as string)})`);
    else if (group.length > 1) rules.push(`(regex ${sbplString(regexOf(prefix, group))})`);
    group = [];
  };
  for (const dir of [...dirs].sort()) {
    if (group.length === 0) {
      group = [dir];
      prefix = dir;
      continue;
    }
    const shared = commonPrefix(prefix, dir);
    if (Buffer.byteLength(regexOf(shared, [...group, dir])) > REGEX_BYTES) {
      flush();
      group = [dir];
      prefix = dir;
    } else {
      group.push(dir);
      prefix = shared;
    }
  }
  flush();
  return `(version 1)\n(allow default)\n${rules.map((rule) => `(deny ${DENIED} ${rule})\n`).join("")}`;
}

/** The regular expression that matches each of `paths` whole, which all start with `prefix`. */
function regexOf(prefix: string, paths: readonly string[]): string {
  return `^${regexText(prefix)}(${paths.map((path) => regexText(path.slice(prefix.length))).join("|")})$`;
}

/** `text` matched as it is in a regular expression. */
function regexText(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|]/g, (char) => `\\${char}`);
}

/** `text` as a string of the profile's language. */
function sbplString(text: string): string {
  return `"${text.replace(/[\\"]/g, (char) => `\\${char}`)}"`;
}

/** The longest text both `a` and `b` start with, never ending inside a character that takes two code units. */
function commonPrefix(a: string, b: string): string {
  let end = 0;
  while (end < a.length && end < b.length && a[end] === b[end]) end += 1;
  const last = a.charCodeAt(end - 1);
  if (end > 0 && last >= 0xd800 && last <= 0xdbff) end -= 1;
  return a.slice(0, end);
}

/**
 * bubblewrap's options, each ending with a NUL: no user namespace for the command, the host's file system bound whole,
 * each of `dirs` bound onto itself, those above first, no capability kept, so that a command run as root cannot unmount
 * one, and the command's directory `cwd`. bubblewrap reads them from a file (bwrapArgv): a list of thousands of paths
 * can be longer than the system lets a command line be. The command is not among them: bubblewrap takes it from its
 * command line only.
 */
export function bwrapArguments(dirs: readonly Buffer[], cwd: string): Buffer {
  const args: Buffer[] = [...NO_NAMESPACES, "--dev-bind", "/", "/"].map((arg) => Buffer.from(arg));
  for (const dir of dirs) args.push(Buffer.from("--bind"), dir, dir);
  args.push(Buffer.from("--cap-drop"), Buffer.from("ALL"), Buffer.from("--chdir"), Buffer.from(cwd));
  return Buffer.concat(args.flatMap((arg) => [arg, Buffer.from([0])]));
}

/**
 * The start of the command line that runs `program`, bubblewrap, with the options in `file`, which it reads from
 * descriptor 9; the command and its arguments follow it.
 */
export function bwrapArgv(program: string, file: string): [string, ...string[]] {
  return ["/bin/sh", "-c", 'file=$1; shift; exec "$0" --args 9 -- "$@" 9<"$file"', program, file];
}

/**
 * `argv` run by a shell that first makes the empty file `marker`: in the sandbox, it is the first process, so a marker
 * that is not there once the process has ended means the sandbox never started the command.
 */
export function markedArgv(marker: string, argv: readonly [string, ...string[]]): [string, ...string[]] {
  return ["/bin/sh", "-c", ': > "$0" && exec "$@"', marker, ...argv];
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
