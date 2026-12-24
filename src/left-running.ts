import { type ChildProcess, type SpawnSyncOptionsWithStringEncoding, spawn, spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { closeSync, fstatSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync } from "node:fs";
import type { Socket } from "node:net";
import { getPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { PS, parseStat } from "./process-table.js";
import { escapeControlCharacters } from "./text.js";

// What a step leaves running (CORE-1530, CORE-1533). A step here is the first gits of `run`, an agent turn, the setup
// command, a gate command, the check, or the gits of a turn's commit. A process can leave the step's process group and
// session, and once its parent has ended nothing in a process table says who started it. So each step starts with a mark
// that what it starts gets too, and once it has ended the driver looks at every process of the machine. None is sent a
// signal but one that is shown to be the step's:
//
// - On macOS the mark is two things. A nice value above the driver's: without root nothing can lower it again, so a
//   process below it was not started by the step. And descriptor 3, open on a file that has no name, another for each
//   step: who holds it was started by the step. A program can close it, as node and Python do for what they start, and a
//   job of a person's can be as nice, so a new process with the first and not the second is not told.
// - On Linux it is the limit on file locks, which the kernel shows and does not enforce, set to a number that no other
//   step has. It can only be lowered without root: with that number a process is the step's, with none it is not, and
//   with another it is not told.
//
// One that is not told gets no signal: it is named, and the step's result does not count. Two kinds have such a nice value
// or limit and are another's all the same: a job of launchd, and what the step of another driver started. Each driver
// keeps a process of its own running with the mark of its steps, in its own process group. Nothing a step starts can join
// that group, so the process there says which marks another driver gives.

/** A process of the machine, and what of the mark it has. */
interface Seen {
  pid: number;
  /** Its id, and its start where that comes with it: what names it when the processes are read again. */
  name: string;
  parent: number;
  group: number;
  /** The name of its program. */
  program: string;
  /** What nothing changes back without root: its nice value, or its hard limit on file locks. */
  value: number;
  /** True when `value` is what a process of a step can have. */
  lasting: boolean;
  /** Runs as the driver's user. */
  owned: boolean;
  /** Whether it holds the step's file, where the list says it. */
  proof?: (file: number) => boolean;
}

/** The same, and whose it is by that. */
export interface Member extends Pick<Seen, "pid" | "name" | "parent" | "program"> {
  whose: "the step's" | "another's" | "not told";
  /**
   * False when what it started may still be the step's. On Linux a process with no mark can be the parent of one whose own
   * parent ended, as the systemd of a desktop session is, so there it says nothing of its children.
   */
  leads: boolean;
}

export interface Mark {
  /** What starts a program with the mark, before the program's own arguments. */
  readonly prefix: readonly string[];
  /** The file each process of the step holds open as descriptor 3. */
  readonly file: number;
  /** The other processes of the machine, or null when they cannot be read. */
  readonly members: () => Member[] | null;
  /** The names of those that ran before the step, or at the last `forget`: null when they cannot be read. */
  known: ReadonlySet<string> | null;
}

/** By their paths, as PS: one in a directory of the PATH could be a turn's. */
const SH = "/bin/sh";
const NICE = "/usr/bin/nice";
const LSOF = "/usr/sbin/lsof";
const LAUNCHCTL = "/bin/launchctl";
/** How much nicer a step is than the driver, at least: zsh makes a job in the background 5 nicer. */
const RAISE = 6;
const HIGHEST = 20;
/** The most a read of the processes may take: lsof can hang on a file system that does not answer. */
const READ_MS = 10_000;

/** How this driver marks its steps, and how the system shows the marks of the machine's processes. */
interface Marking {
  /** What starts a program with the mark of a step, and those of `among` that such a step started. */
  step: (file: number) => { prefix: readonly string[]; proven: (among: readonly Seen[]) => ReadonlySet<number> };
  /** Every process that runs, the driver included: null when none can be read. */
  list: () => Seen[] | null;
  /** True when one driver gives both values to its steps. */
  alike: (one: number, other: number) => boolean;
  /** The value of this driver's steps, or of one of them. */
  value: number;
  /** False when a process of the driver's does not get what lasts: another sandbox can refuse it. */
  lasts: boolean;
  /** This driver's process that shows its mark. */
  shows: number | undefined;
}

/** From the driver's first step until it ends. */
let ready: Promise<Marking> | undefined;
/** The names of all that ran when the driver last looked, or null when it did not see them. */
let lastSeen: ReadonlySet<string> | null = null;

const namesOf = (seen: readonly { name: string }[]): ReadonlySet<string> => new Set(seen.map(({ name }) => name));

/** Every process, or null when they cannot be read, as in a sandbox that hides them. */
function look({ list, shows }: Marking): Seen[] | null {
  const all = list();
  const whole = all !== null && [process.pid, shows].every((own) => all.some(({ pid }) => pid === own));
  lastSeen = whole ? namesOf(all) : null;
  return whole ? all : null;
}

/**
 * The mark of a step that runs from now until `closeMark`. What ran when the driver last looked is not the step's, so a
 * process that started since the step before is looked for too. Where the driver's own marked process does not show,
 * nothing can be looked for here. Where that one lacks the part that lasts, only what is proven is the step's, and what is
 * new in the driver's own process group is not told.
 */
export async function newMark(): Promise<Mark> {
  ready ??= process.platform === "linux" ? byLimit() : byNice();
  const marking = await ready;
  const file = unnamedFile();
  if (lastSeen === null) look(marking);
  const { prefix, proven } = marking.step(file);
  /** Those that are not told by their mark, and that were found to be another's. */
  const excused = new Set<string>();
  const mark: Mark = {
    prefix: marking.lasts ? prefix : [],
    file,
    members: () => {
      const all = look(marking);
      const known = mark.known ?? new Set();
      return all && told(marking, all, known, proven(all.filter((one) => isNew(marking, one, known))), excused);
    },
    known: lastSeen,
  };
  return mark;
}

/** Counts what runs now as somebody else's: what the step left was looked for just before. */
export function forget(mark: Mark): void {
  const now = mark.members();
  mark.known = now === null ? null : lastSeen;
}

export function closeMark(mark: Mark): void {
  closeSync(mark.file);
}

function unnamedFile(): number {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-mark-"));
  try {
    return openSync(join(dir, "mark"), "wx", 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Whether `one` started after those of `known` and may have the mark of a step. */
const isNew = ({ lasts, shows }: Marking, one: Seen, known: ReadonlySet<string>): boolean =>
  (one.lasting || !lasts) && !known.has(one.name) && one.pid !== shows && one.pid !== process.pid;

/** Whose each of `all` is, but the driver and the process that shows its mark, when `proven` are the step's. */
function told(
  marking: Marking,
  all: readonly Seen[],
  known: ReadonlySet<string>,
  proven: ReadonlySet<number>,
  excused: Set<string>,
): Member[] {
  const group = all.find(({ pid }) => pid === process.pid)?.group;
  const open = (one: Seen): boolean =>
    !excused.has(one.name) && (marking.lasts ? one.lasting && one.owned : one.group === group);
  const members = (): Member[] =>
    all
      .filter(({ pid }) => pid !== process.pid && pid !== marking.shows)
      .map((one) => {
        const whose = proven.has(one.pid) ? "the step's" : open(one) ? "not told" : "another's";
        const { pid, name, parent, program } = one;
        return { pid, name, parent, program, whose, leads: process.platform !== "linux" || one.lasting };
      });
  const found = members();
  const left = new Set(leftOf(found, known, process.pid).flatMap((one) => (one.whose === "not told" ? [one.pid] : [])));
  if (left.size === 0) return found;
  const shown = shownByOthers(marking, all);
  const jobs = launchdJobs();
  for (const { pid, name, value } of all) {
    if (left.has(pid) && (jobs.has(pid) || shown.some((other) => marking.alike(value, other)))) excused.add(name);
  }
  return members();
}

/** What the command line of a driver's process that shows its mark ends with. */
const SHOWS = "pharn-loop-mark";

/**
 * The values that other drivers' steps have, by the process each driver keeps with its mark: one whose parent has no mark
 * and is in the same process group. What a step starts is in another session than any such driver, so it cannot join that
 * group, whatever command line it takes. Two values of this driver's own steps are never among them.
 */
function shownByOthers({ alike, value }: Marking, all: readonly Seen[]): number[] {
  const byPid = new Map(all.map((one) => [one.pid, one]));
  const kept = all.filter((one) => {
    const parent = byPid.get(one.parent);
    return one.lasting && parent !== undefined && !parent.lasting && parent.group === one.group;
  });
  if (kept.length === 0) return [];
  const commands = commandsOf(kept.map(({ pid }) => pid));
  return kept
    .filter(({ pid }) => commands.get(pid)?.command.endsWith(` ${SHOWS}`))
    .flatMap((one) => (alike(one.value, value) ? [] : [one.value]));
}

/** The ids of the jobs of launchd: Spotlight's, for one, run as the user with a high nice value. None on Linux. */
function launchdJobs(): ReadonlySet<number> {
  if (process.platform === "linux") return new Set();
  const { stdout } = spawnSync(LAUNCHCTL, ["list"], READING);
  return new Set((stdout ?? "").split("\n").flatMap((line) => line.match(/^[1-9][0-9]*(?=\t)/)?.map(Number) ?? []));
}

/**
 * Starts the process that shows the driver's mark, as a step starts and in the driver's own process group, and waits
 * until it is past `prefix`. It ends with the driver, once its input does: undefined when none can start.
 */
async function startShowing(prefix: readonly string[], file: number): Promise<number | undefined> {
  const script = "trap '' INT TERM HUP; echo; read -r _";
  const [program = SH, ...args] = [...prefix, SH, "-c", script, SHOWS];
  const child: ChildProcess = spawn(program, args, { stdio: ["pipe", "pipe", "ignore", file] });
  child.stdin?.on("error", () => {});
  const ended = new Promise<void>((resolve) => child.on("error", () => resolve()).on("close", () => resolve()));
  await Promise.race([new Promise((resolve) => child.stdout?.once("data", resolve)), ended]);
  child.stdout?.destroy();
  // It does not keep the driver from ending.
  (child.stdin as Socket | null)?.unref();
  child.unref();
  return child.pid;
}

const READING: SpawnSyncOptionsWithStringEncoding = {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "ignore"],
  timeout: READ_MS,
  killSignal: "SIGKILL",
  maxBuffer: 64 * 1024 * 1024,
};

async function byNice(): Promise<Marking> {
  const own = getPriority();
  const user = process.getuid?.();
  const marking: Marking = {
    step: (file) => ({
      prefix: [NICE, "-n", String(marking.value - own)],
      proven: (among) => {
        const asked = among.filter(({ proof }) => proof === undefined).map(({ pid }) => pid);
        const held = asked.length === 0 ? [] : (lsof(["-p", asked.join(",")]) ?? []);
        const those = held.filter(({ files }) => holds(files, file)).map(({ p }) => Number(p));
        return new Set([...those, ...among.filter(({ proof }) => proof?.(file)).map(({ pid }) => pid)]);
      },
    }),
    list: () => {
      const lasting = (nice: number): boolean => nice >= marking.value && nice > own;
      return (
        (listByPs() ?? listByLsof())?.map(({ uid, ...one }) => ({
          ...one,
          lasting: lasting(one.value),
          owned: uid === user,
        })) ?? null
      );
    },
    alike: (one, other) => one === other,
    value: Math.min(own + RAISE, HIGHEST),
    lasts: false,
    shows: undefined,
  };
  // The first value that no other driver's steps have, so that what those leave is told from what this one's do.
  const taken = shownByOthers({ ...marking, value: Number.NaN }, marking.list() ?? []);
  for (let value = own + RAISE; value <= HIGHEST; value += 1) {
    if (taken.includes(value)) continue;
    marking.value = value;
    break;
  }
  const file = unnamedFile();
  try {
    marking.shows = await startShowing(marking.step(file).prefix, file);
  } finally {
    closeSync(file);
  }
  marking.lasts = marking.value > own && niceOf(marking.shows) === marking.value;
  return marking;
}

type Listed = Omit<Seen, "lasting" | "owned"> & { uid: number };

/** Every process at one moment, but for those that have ended: null where another sandbox does not let ps start. */
function listByPs(): Listed[] | null {
  const keys = ["pid", "ppid", "pgid", "ruid", "nice", "state", "lstart", "ucomm"];
  const args = ["-A", ...keys.flatMap((key) => ["-o", `${key}=`])];
  const ps = spawnSync(PS, args, { ...READING, env: { ...process.env, LC_ALL: "C" } });
  return ps.status === 0 ? parseList(ps.stdout) : null;
}

/** ps's lines: the start is five words, and the name of the program may hold spaces. */
export function parseList(text: string): Listed[] {
  return text.split("\n").flatMap((line) => {
    const [, pid = "", parent, group, uid, value, start, program = ""] =
      line.match(/^ *(\d+) +(\d+) +(\d+) +(\d+) +(-?\d+) +[^ Z]\S* +(\S+ +\S+ +\S+ +\S+ +\S+) *(.*?) *$/) ?? [];
    if (pid === "") return [];
    const [name, numbers] = [`${pid} ${start}`, [pid, parent, group, uid, value].map(Number)];
    const [id = 0, parentId = 0, groupId = 0, user = 0, nice = 0] = numbers;
    return [{ pid: id, name, parent: parentId, group: groupId, uid: user, value: nice, program }];
  });
}

/** The user's processes as lsof lists them, one after another: it misses a chain of short ones that each start the next. */
function listByLsof(): Listed[] | null {
  const uid = process.getuid?.() ?? 0;
  const listed = lsof(["-u", String(uid)], "g", "R", "c");
  return (
    listed?.flatMap(({ p = "", g, R, c = "", files }) => {
      const pid = Number(p);
      const value = niceOf(pid);
      const proof = (file: number): boolean => holds(files, file);
      return value === null
        ? []
        : [{ pid, name: p, parent: Number(R), group: Number(g), uid, value, program: c, proof }];
    }) ?? null
  );
}

/** The nice value of the process, or null when it has ended. */
function niceOf(pid: number | undefined): number | null {
  if (pid === undefined) return null;
  try {
    return getPriority(pid);
  } catch {
    return null;
  }
}

type Fields = Record<string, string>;
type Lsof = Fields & { files: Fields[] };

/** What lsof says of the processes that `select` names, or null: each field by its letter, and some of its files. */
function lsof(select: readonly string[], ...fields: string[]): Lsof[] | null {
  const which = ["-n", "-P", "-w", "+c", "0", "-a", ...select, "-d", "cwd,3"];
  const read = spawnSync(LSOF, [...which, "-F", `pfDi${fields.join("")}`], READING);
  // It exits 1 when one of the processes has ended, and says what it found of the others.
  return read.stdout ? parseLsof(read.stdout) : null;
}

/** Whether `files`, of a process as lsof lists them, have `file` as descriptor 3. */
function holds(files: readonly Fields[], file: number): boolean {
  const { dev, ino } = fstatSync(file);
  return files.some(({ f, D, i }) => f === "3" && Number(D) === dev && Number(i) === ino);
}

/** lsof's fields, a line each, the letter first: a process starts with `p`, and each of its files with `f`. */
export function parseLsof(text: string): Lsof[] {
  const found: { of: Fields; files: Fields[] }[] = [];
  for (const line of text.split("\n")) {
    const [key, value] = [line.slice(0, 1), line.slice(1)];
    if (key === "p") found.push({ of: { p: value }, files: [] });
    const last = found.at(-1);
    if (key === "" || key === "p" || last === undefined) continue;
    if (key === "f") last.files.push({ f: value });
    else (last.files.at(-1) ?? last.of)[key] = value;
  }
  return found.map(({ of, files }) => ({ ...of, files }) as Lsof);
}

/** dash and busybox take -w for the limit on file locks, bash -x. A shell that takes neither starts the program without. */
const LIMITED = 'ulimit -w "$1" 2>/dev/null || ulimit -x "$1" 2>/dev/null; shift; exec "$@"';
/** The random number is no lower than this, so that no limit another program sets for itself is likely to be the same. */
const RANDOM_FROM = 2 ** 40;
/** The most steps of one driver: their numbers follow the random one, which its process shows. */
const STEPS = 2 ** 20;

async function byLimit(): Promise<Marking> {
  const own = limitOf("self") ?? 0;
  const user = process.getuid?.();
  // With a low limit there already, there is no room for such a number, and no mark: nothing is told then.
  const room = own > 2 * RANDOM_FROM;
  const first = room ? STEPS * randomInt(RANDOM_FROM / STEPS, Math.min(own, 2 ** 48) / STEPS) : Number.NaN;
  let steps = 0;
  const prefixOf = (limit: number): string[] => (room ? [SH, "-c", LIMITED, "sh", String(limit)] : []);
  const marking: Marking = {
    step: () => {
      steps += 1;
      const limit = first + steps;
      const proven = (among: readonly Seen[]) =>
        new Set(among.flatMap((one) => (one.value === limit ? [one.pid] : [])));
      return { prefix: prefixOf(limit), proven };
    },
    list: () => {
      let names: string[];
      try {
        names = readdirSync("/proc");
      } catch {
        return null;
      }
      return names.flatMap((id) => {
        const entry = /^[0-9]+$/.test(id) ? procEntry(Number(id)) : null;
        if (entry === null || entry.ended) return [];
        const { pid, start, parent, group, program } = entry;
        const value = limitOf(pid);
        if (value === null) return [];
        const lasting = value < own;
        const owned = lasting && runsAs(pid) === user;
        return [{ pid, name: `${pid} ${start}`, parent, group, program, value, lasting, owned }];
      });
    },
    alike: (one, other) => Math.floor(one / STEPS) === Math.floor(other / STEPS),
    value: first,
    lasts: false,
    shows: undefined,
  };
  const file = unnamedFile();
  try {
    marking.shows = await startShowing(prefixOf(first), file);
  } finally {
    closeSync(file);
  }
  marking.lasts = room && marking.shows !== undefined && limitOf(marking.shows) === first;
  return marking;
}

/** The user a process runs as, or null when it has ended. Its directory can name another: root, of one that is not dumpable. */
function runsAs(pid: number): number | null {
  try {
    return Number(readFileSync(`/proc/${pid}/status`, "utf8").match(/^Uid:\s+(\d+)/m)?.[1]);
  } catch {
    return null;
  }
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
 * Those of `members` that the step left, and those that are not told: neither one that `known` names, nor one that descends
 * from such a one, from another's or from `driver`. Process 1 is no such parent: it takes in each process whose parent
 * ended.
 */
export function leftOf(members: readonly Member[], known: ReadonlySet<string>, driver: number): Member[] {
  const others = new Set([driver]);
  for (const { pid, name, whose, leads } of members) {
    if (leads && (whose === "another's" || known.has(name))) others.add(pid);
  }
  others.delete(1);
  // A set iterates over what is added to it meanwhile, so this walks down to the last descendant.
  for (const parent of others) {
    for (const one of members) if (one.parent === parent && one.whose !== "the step's") others.add(one.pid);
  }
  return members.filter(
    ({ pid, name, whose }) => whose === "the step's" || (whose === "not told" && !others.has(pid) && !known.has(name)),
  );
}

/** How long a process gets to end from its SIGTERM on. */
const GRACE_MS = 1_000;
/** How long after its first signal `endLeft` goes on when what it finds is new each time. */
const GIVE_UP_MS = 5_000;
/** How often the processes are read again once something was there, for what that one started meanwhile. */
const LOOKS = 3;
/**
 * How long one that is not told gets to end by itself, from the first look that showed one: the `git gc` that git starts
 * in the background after a commit does, and a step's result counts then. A test shortens it.
 */
export const LET_END = { ms: 10_000 };

/** What a step left running: what it was, as text. */
export interface Left {
  ended: string[];
  /** What started meanwhile, and what the mark does not tell from the step's: it still runs. */
  notTold: string[];
}

/**
 * Ends what the step of `mark` left running: each gets SIGTERM, and SIGKILL once GRACE_MS have passed since then, however
 * long a look takes. It sends no signal to any other process. Null when nothing can be looked for here. Throws when what
 * the step left does not end, or goes on starting others.
 */
export async function endLeft(mark: Mark): Promise<Left | null> {
  const { known } = mark;
  if (known === null) return null;
  const ended = new Map<string, string>();
  /** When each of them got its SIGTERM, and Infinity once it got SIGKILL. */
  const told = new Map<string, number>();
  let from = Number.POSITIVE_INFINITY;
  let notToldFrom = Number.POSITIVE_INFINITY;
  let notToldInARow = 0;
  let looks = 1;
  for (let quiet = 0; quiet < looks; await wait(quiet < looks ? 20 : 0)) {
    const members = mark.members();
    if (members === null) throw new Error("the processes that run can no longer be read");
    const left = leftOf(members, known, process.pid);
    const now = performance.now();
    quiet = left.length === 0 ? quiet + 1 : 0;
    if (left.length === 0) {
      notToldInARow = 0;
      continue;
    }
    looks = LOOKS;
    const steps = left.filter(({ whose }) => whose === "the step's");
    notToldInARow = steps.length < left.length ? notToldInARow + 1 : 0;
    if (notToldInARow > 0) notToldFrom = Math.min(notToldFrom, now);
    if (steps.length === 0) {
      // Not on one look alone: one of the step's that starts between ps and lsof shows without its proof once.
      if (now - notToldFrom > LET_END.ms && notToldInARow > 1)
        return { ended: [...ended.values()], notTold: described(left) };
      continue;
    }
    const stubborn = steps.filter(({ name }) => now - (told.get(name) ?? now) > GRACE_MS);
    if (stubborn.length === 0 && now - from > GIVE_UP_MS) {
      const them = fewOf(described(steps));
      throw new Error(`processes were left running that do not end, or that go on starting others: ${them}`);
    }
    for (const { pid, name } of stubborn) {
      send(pid, "SIGKILL");
      told.set(name, Number.POSITIVE_INFINITY);
    }
    const fresh = steps.filter(({ name }) => !told.has(name));
    for (const [at, text] of described(fresh).entries()) ended.set((fresh[at] as Member).name, text);
    for (const { pid, name } of fresh) {
      send(pid, "SIGTERM");
      told.set(name, performance.now());
      from = Math.min(from, performance.now());
    }
  }
  return { ended: [...ended.values()], notTold: [] };
}

function send(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
  try {
    process.kill(pid, signal);
  } catch (error) {
    // ESRCH: it ended meanwhile.
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

/** Kills at once what the step of `mark` is shown to have left running, for a driver that a signal stops. */
export function killLeft(mark: Mark): void {
  for (const { pid, whose } of mark.members() ?? []) if (whose === "the step's") send(pid, "SIGKILL");
}

/** What a person does about processes that are not told. */
const NOT_ENDED = "It ended none of them: end each that is not yours, then start the run again";

/** Why nothing goes on while `processes` run, which `who` may have started. */
export const cannotTell = (who: string, processes: readonly string[]): string =>
  `it cannot tell whether ${who} left these running, which started meanwhile: ${fewOf(processes)}. ${NOT_ENDED}`;

/** True once the driver said that it cannot look here. */
let saidBlind = false;

/**
 * Ends what the step of `mark` left running, and says so through `say`. Returns why the step's result does not count, or
 * null when it does: what the step left does not end, or something else started meanwhile that the mark does not tell from
 * the step's. That is named, and stays.
 */
export async function endLeftOf(mark: Mark, who: string, say: (text: string) => void): Promise<string | null> {
  const line = (text: string): string => {
    const shown = escapeControlCharacters(text);
    say(`pharn-loop: ${shown}\n`);
    return shown;
  };
  try {
    const left = await endLeft(mark);
    if (left === null) {
      if (!saidBlind) line(`cannot look for what ${who} left running: the processes here cannot be read`);
      saidBlind = true;
      return null;
    }
    if (left.ended.length > 0) line(`ended what ${who} left running: ${fewOf(left.ended)}`);
    return left.notTold.length === 0 ? null : line(cannotTell(who, left.notTold));
  } catch (error) {
    return line(`cannot end what ${who} left running: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The most of a command line that a message shows, in characters, and the most processes. */
const SHOWN = 120;
const NAMED = 5;

/** `processes`, as Left gives them, for a message: a few, and how many more. */
export const fewOf = (processes: readonly string[]): string =>
  processes.slice(0, NAMED).join(", ") + (processes.length > NAMED ? ` and ${processes.length - NAMED} more` : "");

/** Each of `members` with its id, and its command and start where those can be read, else the name of its program. */
function described(members: readonly Member[]): string[] {
  const said = commandsOf(members.map(({ pid }) => pid));
  return members.map(({ pid, program }) => {
    const one = said.get(pid);
    const shown = one === undefined ? program : `${[...one.command].slice(0, SHOWN).join("")}, started ${one.start}`;
    return `${pid} (${shown})`;
  });
}

type Command = { command: string; start: string };

/** The command line and the start of each of `pids` that still runs. */
function commandsOf(pids: readonly number[]): Map<number, Command> {
  if (pids.length === 0) return new Map();
  if (process.platform !== "linux") return fromPs(pids);
  return new Map(
    pids.flatMap((pid) => {
      const found = fromProc(pid);
      return found === null ? [] : [[pid, found]];
    }),
  );
}

function fromPs(pids: readonly number[]): Map<number, Command> {
  const ps = spawnSync(PS, ["-ww", "-o", "pid=", "-o", "lstart=", "-o", "command=", "-p", pids.join(",")], {
    ...READING,
    env: { ...process.env, LC_ALL: "C" },
  });
  const said = new Map<number, Command>();
  for (const line of (ps.stdout ?? "").split("\n")) {
    const [, pid, start = "", command = ""] = line.match(/^ *([0-9]+) +(\S+ +\S+ +\S+ +\S+ +\S+) +(.*)$/) ?? [];
    if (pid !== undefined) said.set(Number(pid), { command: command.trimEnd(), start: start.replace(/ +/g, " ") });
  }
  return said;
}

/** The kernel counts a start from its own, in ticks of a hundredth of a second. */
function fromProc(pid: number): Command | null {
  try {
    const command = readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim();
    const ticks = Number(parseStat(readFileSync(`/proc/${pid}/stat`, "utf8"))?.start);
    const up = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]);
    const start = new Date(Date.now() - (up - ticks / 100) * 1000);
    return { command, start: start.toString().slice(0, 24) };
  } catch {
    return null;
  }
}
