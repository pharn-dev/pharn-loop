import { spawn, spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { closeSync, fstatSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { getPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { PS, parseStat } from "./process-table.js";

// What the first gits of `run` leave running (CORE-1530). They run in the driver's own process group, for Ctrl-C and for
// ssh's question on the terminal, and so do the other jobs of a script that starts `run`. Nothing in a process table says
// whose a process there is once its parent has ended. So each of those gits starts with a mark that what it starts gets
// too, and no process is sent a signal but one that holds the mark:
//
// - On macOS two things. A nice value above the driver's: without root nothing can lower it again, so a process below it
//   was not started by git. And descriptor 3, open on a file that has no name: who holds it was started by git. A program
//   can close it, and one of a person's can be as nice, so a new process with the first and not the second is not told.
// - On Linux the limit on file locks, which the kernel shows and does not enforce, set to a number of this run's own. It
//   can only be lowered without root: with that number a process is git's, with none it is not, and with another it is
//   not told.

/** A process of the driver's group, and what of the mark it has. */
interface Seen {
  pid: number;
  /** Its id, and its start where that comes with it: what names it when the group is read again. */
  name: string;
  parent: number;
  /** The name of its program. */
  program: string;
  /** The part that nothing takes off without root. */
  lasting: boolean;
  /** The part that no process has but one a marked git started. */
  proof: boolean;
}

/** The same, and whose it is by that. */
export interface Member extends Pick<Seen, "pid" | "name" | "parent" | "program"> {
  whose: "git's" | "another's" | "not told";
}

export interface GitMark {
  /** What starts a git with the mark, before the git's own arguments. */
  readonly prefix: readonly string[];
  /** The file each of those gits holds open as descriptor 3. */
  readonly file: number;
  /** The other processes of the driver's group, or null when they cannot be read. */
  readonly members: () => Member[] | null;
  /** The names of those that ran before the first git, or at the last `forget`: null when they cannot be read. */
  known: ReadonlySet<string> | null;
}

/** By their paths, as PS: one in a directory of the PATH could be a turn's. */
const SH = "/bin/sh";
const NICE = "/usr/bin/nice";
const LSOF = "/usr/sbin/lsof";
/** How much nicer a marked git is: zsh makes a job in the background 5 nicer. */
const RAISE = 6;
const HIGHEST = 20;
/** The most a read of the group may take: lsof can hang on a file system that does not answer. */
const READ_MS = 10_000;

/** How a system marks a git, and how it shows the marks of the group. */
interface Marking {
  prefix: readonly string[];
  seen: () => Seen[] | null;
}

/**
 * The mark of the gits that run from now until `closeMark`. A process of `run`'s own gets it first, and the group is read
 * while that one runs. Where that one does not show, nothing can be looked for here. Where it lacks the part that cannot
 * be taken off, which another sandbox can refuse, no process is taken for another's for lack of it.
 */
export async function newMark(): Promise<GitMark> {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-mark-"));
  const file = openSync(join(dir, "mark"), "wx", 0o600);
  rmSync(dir, { recursive: true, force: true });
  const { prefix, seen } = process.platform === "linux" ? byLimit() : byNice(file);
  const shown = await whileOneRuns(prefix, file, (pid) => {
    const all = seen();
    const one = all?.find((entry) => entry.pid === pid);
    return all === null || one === undefined ? null : { one, others: all.filter((entry) => entry !== one) };
  });
  if (shown === null) return { prefix: [], file, members: () => null, known: null };
  const lasts = shown.one.lasting;
  const members = (): Member[] | null =>
    seen()?.map(({ lasting, proof, ...one }) => ({
      ...one,
      whose: proof ? "git's" : lasts && !lasting ? "another's" : "not told",
    })) ?? null;
  return { prefix: lasts ? prefix : [], file, members, known: namesOf(shown.others) };
}

const namesOf = (members: readonly { name: string }[]): ReadonlySet<string> => new Set(members.map(({ name }) => name));

/** Counts what runs now as somebody else's: what `mark`'s gits left was looked for just before. */
export function forget(mark: GitMark): void {
  const now = mark.members();
  mark.known = now === null ? null : namesOf(now);
}

export function closeMark(mark: GitMark): void {
  closeSync(mark.file);
}

/** What `look` says of a process that starts as a marked git does, by its id: null when none can start. */
async function whileOneRuns<T>(
  prefix: readonly string[],
  file: number,
  look: (pid: number) => T | null,
): Promise<T | null> {
  const [program = SH, ...args] = [...prefix, SH, "-c", "echo; read -r _"];
  const child = spawn(program, args, { stdio: ["pipe", "pipe", "ignore", file] });
  // It writes a line once it is past the prefix, and ends when its input does.
  child.stdin?.on("error", () => {});
  const ended = new Promise<void>((resolve) => child.on("error", () => resolve()).on("close", () => resolve()));
  await Promise.race([new Promise((resolve) => child.stdout?.once("data", resolve)), ended]);
  try {
    return child.pid === undefined ? null : look(child.pid);
  } finally {
    child.stdin?.end();
    await ended;
  }
}

function byNice(file: number): Marking {
  const own = getPriority();
  const raised = Math.min(own + RAISE, HIGHEST);
  const { dev, ino } = fstatSync(file);
  const group = lsof("-p", process.pid, "g")?.[0]?.g;
  const seen = (): Seen[] | null => {
    const read = group === undefined ? null : lsof("-g", group, "R", "c", "f", "D", "i");
    if (read === null) return null;
    const listed = read.flatMap(({ p: name = "", R, c: program = "", files }) => {
      const pid = Number(name);
      const nice = pid === process.pid ? null : niceOf(pid);
      if (nice === null) return [];
      const proof = files.some(({ f, D, i }) => f === "3" && Number(D) === dev && Number(i) === ino);
      return [{ pid, name, parent: Number(R), program, lasting: nice >= raised, proof }];
    });
    // lsof lists the ids first and reads each after, so it shows none of a chain of short processes that each start the
    // next. ps takes all at one moment, and does not show the file: such a process has no proof.
    const ids = new Set([process.pid, ...listed.map(({ pid }) => pid)]);
    for (const { nice, ...one } of inGroup(group as string)) {
      if (!ids.has(one.pid)) listed.push({ ...one, lasting: nice >= raised, proof: false });
    }
    return listed;
  };
  return { prefix: [NICE, "-n", String(raised - own)], seen };
}

/** The processes of the group as ps shows them, but for ended ones: none where another sandbox does not let it start. */
function inGroup(group: string): (Pick<Seen, "pid" | "name" | "parent" | "program"> & { nice: number })[] {
  const ps = spawnSync(
    PS,
    ["-A", ...["pid", "ppid", "pgid", "nice", "state", "ucomm"].flatMap((key) => ["-o", `${key}=`])],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: READ_MS,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  return (ps.status === 0 ? ps.stdout.split("\n") : []).flatMap((line) => {
    const [, name = "", parent, at, nice, program = ""] =
      line.match(/^ *([0-9]+) +([0-9]+) +([0-9]+) +(-?[0-9]+) +[^ Z]\S* +(.*?) *$/) ?? [];
    return at === group ? [{ pid: Number(name), name, parent: Number(parent), program, nice: Number(nice) }] : [];
  });
}

/** The nice value of the process, or null when it has ended. */
function niceOf(pid: number): number | null {
  try {
    return getPriority(pid);
  } catch {
    return null;
  }
}

type Fields = Record<string, string>;
type Listed = Fields & { files: Fields[] };

/** What lsof says of the processes that `by` and `id` select, or null: each field by its letter, and some of its files. */
function lsof(by: "-p" | "-g", id: string | number, ...fields: string[]): Listed[] | null {
  const args = ["-n", "-P", "-w", "+c", "0", "-a", by, String(id), "-d", "cwd,3", "-F", `p${fields.join("")}`];
  const read = spawnSync(LSOF, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: READ_MS,
    killSignal: "SIGKILL",
    maxBuffer: 64 * 1024 * 1024,
  });
  return read.status === 0 ? parseLsof(read.stdout) : null;
}

/** lsof's fields, a line each, the letter first: a process starts with `p`, and each of its files with `f`. */
export function parseLsof(text: string): Listed[] {
  const found: { of: Fields; files: Fields[] }[] = [];
  for (const line of text.split("\n")) {
    const [key, value] = [line.slice(0, 1), line.slice(1)];
    if (key === "p") found.push({ of: { p: value }, files: [] });
    const last = found.at(-1);
    if (key === "" || key === "p" || last === undefined) continue;
    if (key === "f") last.files.push({ f: value });
    else (last.files.at(-1) ?? last.of)[key] = value;
  }
  return found.map(({ of, files }) => ({ ...of, files }) as Listed);
}

/** dash and busybox take -w for the limit on file locks, bash -x. A shell that takes neither starts the program without. */
const LIMITED = 'ulimit -w "$1" 2>/dev/null || ulimit -x "$1" 2>/dev/null; shift; exec "$@"';
/** The random number is no lower than this, so that no limit another program sets for itself is likely to be the same. */
const RANDOM_FROM = 2 ** 40;

function byLimit(): Marking {
  const own = limitOf("self") ?? 0;
  // With a low limit there already, there is no room for such a number, and no mark: nothing is told then.
  const limit = own > 2 * RANDOM_FROM ? randomInt(RANDOM_FROM, Math.min(own, 2 ** 48)) : null;
  const group = procEntry(process.pid)?.group;
  const seen = (): Seen[] | null => {
    let names: string[];
    try {
      names = readdirSync("/proc");
    } catch {
      return null;
    }
    return names.flatMap((id) => {
      const entry = /^[0-9]+$/.test(id) ? procEntry(Number(id)) : null;
      if (entry === null || entry.ended || entry.group !== group || entry.pid === process.pid) return [];
      const { pid, start, parent, program } = entry;
      const has = limitOf(pid);
      if (has === null) return [];
      return [{ pid, name: `${pid} ${start}`, parent, program, lasting: has < own, proof: has === limit }];
    });
  };
  return { prefix: limit === null ? [] : [SH, "-c", LIMITED, "sh", String(limit)], seen };
}

/** The hard limit on file locks of a process, or null when it has ended or none can be read. */
function limitOf(pid: number | "self"): number | null {
  try {
    return lockLimit(readFileSync(`/proc/${pid}/limits`, "utf8"));
  } catch {
    return null;
  }
}

/** The hard limit on file locks that a `/proc/<pid>/limits` shows, or null when it shows none. */
export function lockLimit(text: string): number | null {
  const hard = text.match(/^Max file locks +\S+ +(\S+)/m)?.[1];
  if (hard === undefined) return null;
  return hard === "unlimited" ? Number.POSITIVE_INFINITY : Number(hard);
}

function procEntry(pid: number) {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    const entry = parseStat(text);
    const state = text.charAt(text.lastIndexOf(")") + 2);
    const program = text.slice(text.indexOf("(") + 1, text.lastIndexOf(")"));
    return entry === null ? null : { ...entry, program, ended: state === "Z" || state === "X" };
  } catch {
    return null;
  }
}

/**
 * Those of `members` that git left, and those that are not told: neither one that `known` names, nor one that descends
 * from such a one, from another's or from `driver`. Process 1 is no such parent: it takes in each process whose parent
 * ended.
 */
export function leftOf(members: readonly Member[], known: ReadonlySet<string>, driver: number): Member[] {
  const others = new Set([driver]);
  for (const { pid, name, whose } of members) if (whose === "another's" || known.has(name)) others.add(pid);
  others.delete(1);
  // A set iterates over what is added to it meanwhile, so this walks down to the last descendant.
  for (const parent of others) {
    for (const one of members) if (one.parent === parent && one.whose !== "git's") others.add(one.pid);
  }
  return members.filter(({ pid, name, whose }) => whose === "git's" || (!others.has(pid) && !known.has(name)));
}

/** How long a process gets to end from its SIGTERM on, and one that is not told to be gone from the first look that showed one. */
const GRACE_MS = 1_000;
/** How long after its first signal `endLeft` goes on when what it finds is new each time. */
const GIVE_UP_MS = 5_000;
/** How often the group is read again once something was there, for what that one started meanwhile. */
const LOOKS = 3;

/** What the gits of a mark left running: what it was, as text. */
export interface Left {
  ended: string[];
  /** What started in the driver's group meanwhile, and what the mark does not tell from git's: it still runs. */
  notTold: string[];
}

/**
 * Ends what `mark`'s gits left running: each gets SIGTERM, and SIGKILL once GRACE_MS have passed since then, however long
 * a look at the group takes. It sends no signal to any other process. Null when nothing can be looked for here. Throws
 * when what git left does not end, or goes on starting others.
 */
export async function endLeft(mark: GitMark): Promise<Left | null> {
  const { known } = mark;
  if (known === null) return null;
  const ended = new Map<string, string>();
  /** When each of them got its SIGTERM, and Infinity once it got SIGKILL. */
  const told = new Map<string, number>();
  let from = Number.POSITIVE_INFINITY;
  let notToldFrom = Number.POSITIVE_INFINITY;
  let notToldInARow = 0;
  const send = (pid: number, signal: "SIGTERM" | "SIGKILL"): void => {
    try {
      process.kill(pid, signal);
    } catch (error) {
      // ESRCH: it ended meanwhile.
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  };
  let looks = 1;
  for (let quiet = 0; quiet < looks; await wait(quiet < looks ? 20 : 0)) {
    const members = mark.members();
    if (members === null) throw new Error("the processes of its process group can no longer be read");
    const left = leftOf(members, known, process.pid);
    const now = performance.now();
    quiet = left.length === 0 ? quiet + 1 : 0;
    if (left.length === 0) {
      notToldInARow = 0;
      continue;
    }
    looks = LOOKS;
    const gits = left.filter(({ whose }) => whose === "git's");
    notToldInARow = gits.length < left.length ? notToldInARow + 1 : 0;
    if (notToldInARow > 0) notToldFrom = Math.min(notToldFrom, now);
    if (gits.length === 0) {
      // Not on one look alone: one of git's that starts between lsof and ps shows without its proof once.
      if (now - notToldFrom > GRACE_MS && notToldInARow > 1)
        return { ended: [...ended.values()], notTold: described(left) };
      continue;
    }
    const stubborn = gits.filter(({ name }) => now - (told.get(name) ?? now) > GRACE_MS);
    if (stubborn.length === 0 && now - from > GIVE_UP_MS) {
      const them = fewOf(described(gits));
      throw new Error(`git left processes running that do not end, or that go on starting others: ${them}`);
    }
    for (const { pid, name } of stubborn) {
      send(pid, "SIGKILL");
      told.set(name, Number.POSITIVE_INFINITY);
    }
    const fresh = gits.filter(({ name }) => !told.has(name));
    for (const [at, text] of described(fresh).entries()) ended.set((fresh[at] as Member).name, text);
    for (const { pid, name } of fresh) {
      send(pid, "SIGTERM");
      told.set(name, performance.now());
      from = Math.min(from, performance.now());
    }
  }
  return { ended: [...ended.values()], notTold: [] };
}

/** The most of a command line that a message shows, in characters, and the most processes. */
const SHOWN = 120;
const NAMED = 5;

/** `processes`, as Left gives them, for a message: a few, and how many more. */
export const fewOf = (processes: readonly string[]): string =>
  processes.slice(0, NAMED).join(", ") + (processes.length > NAMED ? ` and ${processes.length - NAMED} more` : "");

/** Each of `members` with its id, and its command and start where those can be read, else the name of its program. */
function described(members: readonly Member[]): string[] {
  if (members.length === 0) return [];
  const said = process.platform === "linux" ? new Map<number, string>() : fromPs(members.map(({ pid }) => pid));
  return members.map(({ pid, program }) => `${pid} (${said.get(pid) ?? fromProc(pid) ?? program})`);
}

const commandAndStart = (command: string, start: string): string =>
  `${[...command].slice(0, SHOWN).join("")}, started ${start}`;

function fromPs(pids: readonly number[]): Map<number, string> {
  const ps = spawnSync(PS, ["-ww", "-o", "pid=", "-o", "lstart=", "-o", "command=", "-p", pids.join(",")], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
    stdio: ["ignore", "pipe", "ignore"],
    timeout: READ_MS,
    killSignal: "SIGKILL",
  });
  const said = new Map<number, string>();
  for (const line of (ps.stdout ?? "").split("\n")) {
    const [, pid, start = "", command = ""] = line.match(/^ *([0-9]+) +(\S+ +\S+ +\S+ +\S+ +\S+) +(.*)$/) ?? [];
    if (pid !== undefined) said.set(Number(pid), commandAndStart(command, start.replace(/ +/g, " ")));
  }
  return said;
}

/** The kernel counts a start from its own, in ticks of a hundredth of a second. */
function fromProc(pid: number): string | null {
  try {
    const command = readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim();
    const ticks = Number(parseStat(readFileSync(`/proc/${pid}/stat`, "utf8"))?.start);
    const up = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]);
    const start = new Date(Date.now() - (up - ticks / 100) * 1000);
    return commandAndStart(command, start.toString().slice(0, 24));
  } catch {
    return null;
  }
}
