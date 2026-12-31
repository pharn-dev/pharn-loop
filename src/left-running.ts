import { type ChildProcess, type SpawnSyncOptionsWithStringEncoding, spawn, spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { closeSync, fstatSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync } from "node:fs";
import type { Socket } from "node:net";
import { getPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import type { LeftRunning } from "./driver/ports.js";
import type { LeftProcess } from "./driver/stops.js";
import { hasEnded, PS, parseStat } from "./process-table.js";
import { writing } from "./refused-write.js";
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
// keeps a process of its own running, a child in its own process group, whose command line says which mark its steps get.
// A driver has no mark itself, and nothing a step starts can become the child of a process that has none, nor join its
// group. Nor can any process change what another's command line says, as it can its nice value or its limit. So that
// process says which marks another driver gives, and each driver takes one that no other gives.
//
// What a process chooses is never read from a list of them all: the name of its program and its arguments can hold what
// ends a line. A line that is not as it should be, or a list that lacks what must be in it, fails the look. Where the
// processes cannot be read from the start, no run starts (CORE-1617).

/** A process of the machine, and what of the mark it has. */
export interface Seen {
  pid: number;
  /** Its id, and its start where that comes with it: what names it when the processes are read again. */
  name: string;
  parent: number;
  group: number;
  /** Its session, where another process than process 1 can take in one whose parent ended: on Linux. */
  session?: number;
  /** What nothing changes back without root: its nice value, or its hard limit on file locks. */
  value: number;
  /** True when `value` is what a process of a step of some driver can have. */
  lasting: boolean;
  /** Runs as the driver's user. */
  owned: boolean;
  /** Whether it holds the step's file, where the list says it. */
  proof?: (file: number) => boolean;
}

/** The same, and whose it is by that. */
export interface Member extends Pick<Seen, "pid" | "name" | "parent"> {
  whose: "the step's" | "another's" | "not told";
  /**
   * True when its parent may have taken it in once its own had ended, and so says nothing of it: on Linux the systemd of a
   * desktop session does that, and process 1 does it everywhere.
   */
  adopted: boolean;
}

export interface Mark {
  /** What starts a program with the mark, before the program's own arguments. */
  readonly prefix: readonly string[];
  /** The file each process of the step holds open as descriptor 3. */
  readonly file: number;
  /** The other processes of the machine, or null when they cannot be read. */
  readonly members: () => Member[] | null;
  /** The names of those that ran before the step, or at the last `forget`. */
  known: ReadonlySet<string>;
}

/** By their paths, as PS: one in a directory of the PATH could be a turn's. */
const SH = "/bin/sh";
const NICE = "/usr/bin/nice";
const LSOF = "/usr/sbin/lsof";
const LAUNCHCTL = "/bin/launchctl";
/** How much nicer a step is than the driver and than 0, at least: zsh makes a job in the background 5 nicer. */
const RAISE = 6;
const HIGHEST = 20;
/** The most a read of the processes may take: lsof can hang on a file system that does not answer. */
const READ_MS = 10_000;

/** How this driver marks its steps, and how the system shows the marks of the machine's processes. */
export interface Marking {
  /** What starts a program with the mark of a step, and those of `among` that such a step started. */
  step: (file: number) => { prefix: readonly string[]; proven: (among: readonly Seen[]) => ReadonlySet<number> };
  /** Every process that runs, the driver included: null when none can be read. */
  list: () => Seen[] | null;
  /** True when one driver gives both values to its steps. */
  alike: (one: number, other: number) => boolean;
  /** Whether a process with `value` can be from a step of a driver whose steps had `mark` or were numbered from it. */
  mayHave: (value: number, mark: number) => boolean;
  /** The value of this driver's steps, or the first of them: the driver chose it, and reads it from no process. */
  value: number;
  /**
   * Why no run can start here: no process of the driver's gets what lasts, or the processes cannot be read, as in a sandbox
   * that refuses either. Null when each gets it and they can.
   */
  unmarked: string | null;
  /** True where only lsof reads the processes, in a sandbox on macOS: what runs outside that one can be hidden then. */
  partial?: boolean;
  /** This driver's process that shows its mark, by its id. */
  shows: number | undefined;
  /** The same by its name, which holds its start where the list gives that: undefined until the driver saw it. */
  showsAs?: string | undefined;
  /** The command line and the start of each of `pids` that still runs. */
  commands: (pids: readonly number[]) => ReadonlyMap<number, Command>;
  /** The ids of the jobs of the system's own service: none of them is a step's. */
  jobs: () => ReadonlySet<number>;
}

/** From the driver's first step until it ends. */
let ready: Promise<Marking> | undefined;
/** The names of all that ran when the driver last looked, or null when it did not see them. */
let lastSeen: ReadonlySet<string> | null = null;
/** The names of what was found to be another's, also once the driver that showed it has ended. */
const excused = new Set<string>();

const namesOf = (seen: readonly { name: string }[]): ReadonlySet<string> => new Set(seen.map(({ name }) => name));

/**
 * True when the process that shows the driver's mark is among `all` and is still the one the driver started, with that
 * mark. Any process of the user can end it, change what it has, and take its id. None can become a child of the driver in
 * the driver's process group, which is what tells it for certain; its start and its command line have to be the same too.
 */
export function showsStill(marking: Marking, all: readonly Seen[]): boolean {
  const { shows, showsAs, value, unmarked, commands } = marking;
  const [driver, own] = [process.pid, shows].map((id) => all.find(({ pid }) => pid === id));
  if (shows === undefined || driver === undefined || own === undefined) return false;
  if (own.parent !== driver.pid || own.group !== driver.group || own.name !== (showsAs ?? own.name)) return false;
  if (unmarked !== null) return true;
  const said = commands([shows]).get(shows);
  // Where another sandbox does not let ps start, no command line can be read, and there is no start with it.
  const says = said !== undefined && (said.start === "" || said.command.endsWith(` ${SHOWS} ${value}`));
  return says && own.value === value;
}

/**
 * Every process, or null when they cannot be read, as in a sandbox that hides them. So too when the process that shows the
 * driver's mark is not the one it was: each look leaves that one out.
 */
function look(marking: Marking): Seen[] | null {
  const all = marking.list();
  const whole = all !== null && showsStill(marking, all);
  if (whole) marking.showsAs ??= all.find(({ pid }) => pid === marking.shows)?.name;
  lastSeen = whole ? namesOf(all) : null;
  return whole ? all : null;
}

const UNREAD =
  "the processes that run can no longer be read, or the one that shows the driver's mark was ended or changed";

function markingOf(): Promise<Marking> {
  ready ??= process.platform === "linux" ? byLimit() : byNice();
  return ready;
}

/** Why nothing tells a step's processes from a person's here, or null when the mark does: no run starts or goes on then. */
export async function markProblem(): Promise<string | null> {
  return (await markingOf()).unmarked;
}

/** The value of this driver's steps, or the first of them, for the run's state: a later driver's `leftSince` takes it. */
export async function stepMark(): Promise<number> {
  const { value } = await markingOf();
  return Number.isNaN(value) ? 0 : value;
}

/**
 * The mark of a step that runs from now until `closeMark`. What ran when the driver last looked is not the step's, so a
 * process that started since the step before is looked for too. Where the part that lasts cannot be given, only what is
 * proven is the step's, and what is new in the driver's own process group is not told. Throws when the processes cannot be
 * read: no step runs then.
 */
export async function newMark(): Promise<Mark> {
  const marking = await markingOf();
  if (lastSeen === null) look(marking);
  if (lastSeen === null) throw new Error(UNREAD);
  const file = unnamedFile();
  const { prefix, proven } = marking.step(file);
  const mark: Mark = {
    prefix: marking.unmarked === null ? prefix : [],
    file,
    members: () => {
      const all = look(marking);
      return all && told(marking, all, mark.known, proven(all.filter((one) => isNew(marking, one, mark.known))));
    },
    known: lastSeen,
  };
  return mark;
}

/** Counts what runs now as somebody else's: what the step left was looked for just before. Throws as newMark does. */
export function forget(mark: Mark): void {
  if (mark.members() === null || lastSeen === null) throw new Error(UNREAD);
  mark.known = lastSeen;
}

export function closeMark(mark: Mark): void {
  closeSync(mark.file);
}

/** How often a driver looks for what others left while a step of its own goes on: well within LET_END. A test shortens it. */
export const LOOKS_AT_OTHERS = { ms: 5_000 };

/**
 * Notes what other drivers' steps left while `step` runs. A driver whose step left what is not told goes on for as long as
 * that gets to end, and then stops, and nothing says any more whose the process is.
 */
export async function besideOthers<T>(step: Promise<T>): Promise<T> {
  const marking = await markingOf();
  const timer = setInterval(() => {
    const all = marking.unmarked === null ? marking.list() : null;
    if (all !== null)
      excuse(
        marking,
        all,
        all.filter((one) => one.lasting && one.owned),
      );
  }, LOOKS_AT_OTHERS.ms);
  timer.unref();
  try {
    return await step;
  } finally {
    clearInterval(timer);
  }
}

function unnamedFile(): number {
  const temporary = tmpdir();
  const then = "start it outside that one, or with TMPDIR set to a directory it can write in";
  return writing(`the temporary directory ${temporary}`, then, () => {
    const dir = mkdtempSync(join(temporary, "pharn-loop-mark-"));
    try {
      return openSync(join(dir, "mark"), "wx", 0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

/** Whether `one` started after those of `known` and may have the mark of a step. */
const isNew = ({ mayHave, value, unmarked, shows }: Marking, one: Seen, known: ReadonlySet<string>): boolean =>
  (unmarked !== null || mayHave(one.value, value)) &&
  !known.has(one.name) &&
  one.pid !== shows &&
  one.pid !== process.pid;

/** Whether the parent of one of `all` may only have taken it in: see Member. */
function adoptedAmong(all: readonly Seen[]): (one: Seen) => boolean {
  const byPid = new Map(all.map((one) => [one.pid, one]));
  // A step runs in a session of its own, or in the driver's: what it started is in no other process's.
  return (one) => {
    const parent = byPid.get(one.parent);
    if (one.parent === 1) return true;
    return parent !== undefined && one.parent !== process.pid && !parent.lasting && parent.session !== one.session;
  };
}

/** Whose each of `all` is, but the driver and the process that shows its mark, when `proven` are the step's. */
export function told(
  marking: Marking,
  all: readonly Seen[],
  known: ReadonlySet<string>,
  proven: ReadonlySet<number>,
): Member[] {
  const group = all.find(({ pid }) => pid === process.pid)?.group;
  const open = (one: Seen): boolean =>
    !excused.has(one.name) &&
    (marking.unmarked === null ? marking.mayHave(one.value, marking.value) && one.owned : one.group === group);
  const adopted = adoptedAmong(all);
  const members = (): Member[] =>
    all
      .filter(({ pid }) => pid !== process.pid && pid !== marking.shows)
      .map((one) => {
        const whose = proven.has(one.pid) ? "the step's" : open(one) ? "not told" : "another's";
        return { pid: one.pid, name: one.name, parent: one.parent, whose, adopted: adopted(one) };
      });
  const found = members();
  const left = new Set(leftOf(found, known, process.pid).flatMap((one) => (one.whose === "not told" ? [one.pid] : [])));
  if (left.size === 0) return found;
  excuse(
    marking,
    all,
    all.filter(({ pid }) => left.has(pid)),
  );
  return members();
}

/** Takes for another's those of `some` that are jobs of the system's service or have the mark of another driver's steps. */
function excuse(marking: Marking, all: readonly Seen[], some: readonly Seen[]): void {
  if (some.length === 0) return;
  const [others, jobs] = [shownByOthers(marking, all), marking.jobs()];
  for (const { pid, name, value } of some) {
    if (jobs.has(pid) || others.some((other) => marking.alike(value, other))) excused.add(name);
  }
}

/** What the command line of a driver's process that shows its mark ends with, before the value of its steps. */
const SHOWS = "pharn-loop-mark";

/**
 * The values that other drivers give their steps, as the process each keeps for that says on its command line. Such a one
 * has a parent with no mark, in its own process group, that is not process 1: that one takes in what lost its parent, and
 * in a container it can be in a driver's group. This driver's own value is never among them.
 */
export function shownByOthers(marking: Marking, all: readonly Seen[]): number[] {
  const byPid = new Map(all.map((one) => [one.pid, one]));
  const kept = all.filter((one) => {
    const parent = byPid.get(one.parent);
    if (parent === undefined || parent.pid === 1 || one.pid === marking.shows) return false;
    return one.lasting && !parent.lasting && parent.group === one.group;
  });
  if (kept.length === 0) return [];
  const commands = marking.commands(kept.map(({ pid }) => pid));
  return kept.flatMap(({ pid }) => {
    const value = commands.get(pid)?.command.match(/ pharn-loop-mark (\d+)$/)?.[1];
    return value === undefined || marking.alike(Number(value), marking.value) ? [] : [Number(value)];
  });
}

/** The ids of the jobs of launchd: Spotlight's, for one, run as the user with a high nice value. */
const launchdJobs = (): ReadonlySet<number> => parseJobs(spawnSync(LAUNCHCTL, ["list"], READING).stdout ?? "");

/** launchctl's lines: the id of a job that runs, or `-`, its last status and its label. */
export const parseJobs = (text: string): ReadonlySet<number> =>
  new Set((text.match(/^[1-9][0-9]*(?=\t)/gm) ?? []).map(Number));

/**
 * Starts the process that shows the driver's mark, as a step starts and in the driver's own process group, and waits
 * until it is past `prefix`. It ends with the driver, once its input does. It has no id when it cannot start.
 */
async function startShowing(prefix: readonly string[], file: number, value: number): Promise<ChildProcess> {
  const script = "trap '' INT TERM HUP; echo; read -r _";
  const [program = SH, ...args] = [...prefix, SH, "-c", script, SHOWS, String(value)];
  const child: ChildProcess = spawn(program, args, { stdio: ["pipe", "pipe", "ignore", file] });
  child.stdin?.on("error", () => {});
  const ended = new Promise<void>((resolve) => child.on("error", () => resolve()).on("close", () => resolve()));
  await Promise.race([new Promise((resolve) => child.stdout?.once("data", resolve)), ended]);
  child.stdout?.destroy();
  // It does not keep the driver from ending.
  (child.stdin as Socket | null)?.unref();
  child.unref();
  return child;
}

const READING: SpawnSyncOptionsWithStringEncoding = {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "ignore"],
  timeout: READ_MS,
  killSignal: "SIGKILL",
  maxBuffer: 64 * 1024 * 1024,
};

/**
 * The lowest nice value a driver whose own is `own` gives its steps: RAISE above it, and above 0, which is that of a
 * person's processes. A CI system can start its jobs below that, and then nearly everything is nicer than they are.
 */
export const lowestValue = (own: number): number => Math.min(Math.max(own, 0) + RAISE, HIGHEST);

async function byNice(): Promise<Marking> {
  const own = getPriority();
  const lowest = lowestValue(own);
  const user = process.getuid?.();
  // The same one for the life of the driver: the two name a process in another way, and an old one would look new.
  const read = listByPs() === null ? listByLsof : listByPs;
  const partial = read === listByLsof;
  const hidden = partial && (await hidesWhatStarts(listByLsof));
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
    list: () =>
      read()?.map(({ uid, ...one }) => ({
        ...one,
        // From the lowest value on that another driver as nice as this one can give: its process shows which.
        lasting: one.value > own && one.value >= lowest,
        owned: uid === user,
      })) ?? null,
    alike: (one, other) => one === other,
    mayHave: (value, mark) => value >= mark,
    value: lowest,
    unmarked: unmarkedAt(own, hidden),
    partial,
    shows: undefined,
    commands: commandsByPs,
    jobs: launchdJobs,
  };
  const file = unnamedFile();
  try {
    // Each driver starts the process that shows its value first, and then lists the others'. Of two that took the same
    // value the later to list sees the other's, and takes another: no two that go on have the same.
    for (const tried = new Set<number>(); ; ) {
      const shows = await startShowing(marking.step(file).prefix, file, marking.value);
      marking.shows = shows.pid;
      if (marking.unmarked !== null) break;
      if (niceOf(shows.pid) !== marking.value) {
        marking.unmarked =
          "the system refuses to make a process of it nicer, as a sandbox can: start it outside that one, or in one whose " +
          "profile ends with (allow system-sched)";
        break;
      }
      // Asked for as if this driver had no value, since its own is never among them.
      const taken = shownByOthers({ ...marking, value: Number.NaN }, marking.list() ?? []);
      tried.add(marking.value);
      const free: number[] = [];
      for (let value = lowest; value <= HIGHEST; value += 1) {
        if (!taken.includes(value) && !tried.has(value)) free.push(value);
      }
      // With more drivers at once than there are values, two share one.
      if (!taken.includes(marking.value) || free.length === 0) break;
      const exited = new Promise((resolve) => shows.once("exit", resolve));
      shows.ref();
      shows.stdin?.end();
      await exited;
      marking.value = free[randomInt(Math.min(free.length, 4))] as number;
    }
  } finally {
    closeSync(file);
  }
  return marking;
}

/**
 * True when `list` lacks this driver, or a process it starts in a session of its own, as a step can start one. A sandbox can
 * hide every process, or show those of the driver's process group alone (CORE-1617).
 */
export async function hidesWhatStarts(list: () => readonly { pid: number }[] | null): Promise<boolean> {
  const child = spawn(SH, ["-c", "read -r _"], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
  const ended = new Promise<void>((resolve) => child.on("error", () => resolve()).on("close", () => resolve()));
  child.stdin.on("error", () => {});
  const listed = list()?.map(({ pid }) => pid) ?? [];
  child.stdin.end();
  await ended;
  return ![process.pid, child.pid ?? Number.NaN].every((pid) => listed.includes(pid));
}

/**
 * Why a driver whose own nice value is `own` cannot tell a step's processes on macOS, or null when nothing says so yet.
 * `hidden`: neither ps nor lsof shows what a step starts, and then no look sees what it left (CORE-1617).
 */
export function unmarkedAt(own: number, hidden: boolean): string | null {
  if (hidden) {
    return (
      "neither ps nor lsof can read the processes of the machine, as in a sandbox that hides them: start it outside that " +
      "one, or in one whose profile ends with (allow process-info* (target same-sandbox)) (allow process-info-listpids)"
    );
  }
  return own < HIGHEST ? null : `it runs at nice ${own}, and no process can be nicer: start it at 19 or lower`;
}

type Listed = Omit<Seen, "lasting" | "owned"> & { uid: number };

/** Every process at one moment, but for those that have ended: null where ps does not start, or a line of it is not read. */
function listByPs(): Listed[] | null {
  // Nothing here that a process chooses, as the name of its program is.
  const keys = ["pid", "ppid", "pgid", "ruid", "nice", "state", "lstart"];
  const args = ["-A", ...keys.flatMap((key) => ["-o", `${key}=`])];
  const ps = spawnSync(PS, args, { ...READING, env: { ...process.env, LC_ALL: "C" } });
  return ps.status === 0 ? parseList(ps.stdout) : null;
}

/**
 * ps's lines, but for the processes that have ended: null when one is not as it should be. The start is five words, and
 * macOS writes the user `nobody` as -2.
 */
export function parseList(text: string): Listed[] | null {
  const listed: Listed[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const [, pid, parent, group, uid, value, state = "", start] =
      line.match(/^ *(\d+) +(\d+) +(\d+) +(-?\d+) +(-?\d+) +(\S+) +(\S+ +\S+ +\S+ +\S+ +\S+) *$/) ?? [];
    if (pid === undefined) return null;
    if (state.startsWith("Z")) continue;
    const ids = { pid: Number(pid), parent: Number(parent), group: Number(group), uid: Number(uid) };
    listed.push({ ...ids, name: `${pid} ${start}`, value: Number(value) });
  }
  return listed;
}

/** The user's processes as lsof lists them, one after another: it misses a chain of short ones that each start the next. */
function listByLsof(): Listed[] | null {
  const uid = process.getuid?.() ?? 0;
  const listed = lsof(["-u", String(uid)], "g", "R");
  return (
    listed?.flatMap(({ p = "", g, R, files }) => {
      const pid = Number(p);
      const value = niceOf(pid);
      const proof = (file: number): boolean => holds(files, file);
      return value === null ? [] : [{ pid, name: p, parent: Number(R), group: Number(g), uid, value, proof }];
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
  const which = ["-n", "-P", "-w", "-a", ...select, "-d", "cwd,3"];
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

/**
 * The number that the numbers of a driver's steps follow, when its own hard limit is `own`: null when there is no room
 * below that. It is in the upper half of the room, so that a driver inside a step of another still finds some.
 */
export function firstNumber(own: number, pick: (from: number, to: number) => number = randomInt): number | null {
  const most = Math.min(own, 2 ** 48);
  if (!(most >= 2 * RANDOM_FROM)) return null;
  return STEPS * pick(Math.floor(most / 2 / STEPS), Math.floor(most / STEPS));
}

async function byLimit(): Promise<Marking> {
  const own = limitOf("self") ?? 0;
  const user = process.getuid?.();
  const first = firstNumber(own);
  let steps = 0;
  const prefixOf = (limit: number): string[] => (first === null ? [] : [SH, "-c", LIMITED, "sh", String(limit)]);
  const marking: Marking = {
    step: () => {
      steps += 1;
      const limit = (first ?? Number.NaN) + steps;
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
        const { pid, start, parent, group, session } = entry;
        const value = limitOf(pid);
        if (value === null) return [];
        const owned = runsAs(pid) === user;
        return [{ pid, name: `${pid} ${start}`, parent, group, session, value, lasting: value < own, owned }];
      });
    },
    alike: (one, other) => Math.floor(one / STEPS) === Math.floor(other / STEPS),
    // A step can lower its limit further, and not raise it. Whatever the driver's own is: that of one that is gone, whose
    // mark a later driver asks for, can have been higher.
    mayHave: (value, mark) => value < mark + STEPS,
    value: first ?? Number.NaN,
    unmarked:
      first === null
        ? `its own limit on file locks is ${own}, too low to give each step one below it: raise that to ${2 * RANDOM_FROM} at least`
        : null,
    shows: undefined,
    commands: commandsByProc,
    jobs: () => new Set(),
  };
  const file = unnamedFile();
  try {
    marking.shows = (await startShowing(prefixOf(marking.value), file, marking.value)).pid;
  } finally {
    closeSync(file);
  }
  if (marking.unmarked === null && (marking.shows === undefined || limitOf(marking.shows) !== first)) {
    marking.unmarked = "/bin/sh here cannot set the limit on file locks, by which a step's processes are told";
  }
  // Only the reason changes: with another's /proc the limits read above are of other processes, or of none.
  if (marking.unmarked !== null) marking.unmarked = procProblem(procEntry("self")?.pid) ?? marking.unmarked;
  return marking;
}

/**
 * Why `/proc` says nothing of the processes this one starts, when it shows this one, whose id is `own`, as `self`, or not
 * at all: null when the two are the same. A namespace of process ids with a `/proc` of its own has the same (CORE-1641).
 */
export function procProblem(self: number | undefined, own = process.pid): string | null {
  if (self === own) return null;
  return (
    `/proc does not show it by its own process id, ${own}, as in a sandbox or a container that has a namespace of ` +
    "process ids of its own and the /proc of the system around it: start it outside that one, or in one that mounts a " +
    "/proc of its own (bwrap: --proc /proc)"
  );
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

function procEntry(pid: number | "self") {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    const entry = parseStat(text);
    const session = Number(text.slice(text.lastIndexOf(")") + 2).split(" ")[3]);
    return entry === null ? null : { ...entry, session, ended: hasEnded(text) };
  } catch {
    return null;
  }
}

/**
 * Those of `members` that the step left, and those that are not told: neither one that `known` names, nor one that descends
 * from such a one, from another's or from `driver`, as far as its parent says whose it is.
 */
export function leftOf(members: readonly Member[], known: ReadonlySet<string>, driver: number): Member[] {
  const others = new Set([driver]);
  for (const { pid, name, whose } of members) if (whose === "another's" || known.has(name)) others.add(pid);
  // A set iterates over what is added to it meanwhile, so this walks down to the last descendant.
  for (const parent of others) {
    for (const one of members) {
      if (one.parent === parent && !one.adopted && one.whose !== "the step's") others.add(one.pid);
    }
  }
  return members.filter(({ pid, name, whose }) => whose === "the step's" || (!others.has(pid) && !known.has(name)));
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
export const LET_END = { ms: 60_000 };

/** What a step left running: what it was, as text. */
export interface Left {
  ended: string[];
  /** What started meanwhile, and what the mark does not tell from the step's: it still runs. */
  notTold: string[];
  /** What is the step's and the system does not let the driver end, as a process of root's: left out for none. */
  denied?: string[];
  /** Each of the last two, by its fields: left out for none. */
  still?: LeftProcess[];
}

/**
 * Ends what the step of `mark` left running: each gets SIGTERM, and SIGKILL once GRACE_MS have passed since then, however
 * long a look takes. It sends no signal to any other process, and one it may not end keeps it from ending none of the
 * others. Throws when the processes cannot be read, and when what the step left does not end or goes on starting others.
 */
export async function endLeft(mark: Mark): Promise<Left> {
  const { known } = mark;
  const ended = new Map<string, string>();
  /** When each of them got its SIGTERM, and Infinity once it got SIGKILL. */
  const told = new Map<string, number>();
  const denied = new Map<string, LeftProcess>();
  const result = (left: readonly Member[] = []): Left => {
    const [notTold, refused] = [described(left), [...denied.values()]];
    return {
      ended: [...ended.values()],
      notTold: notTold.map(asText),
      ...(refused.length > 0 && { denied: refused.map(asText) }),
      ...(notTold.length + refused.length > 0 && { still: [...notTold, ...refused] }),
    };
  };
  let from = Number.POSITIVE_INFINITY;
  let notToldFrom = Number.POSITIVE_INFINITY;
  let notToldInARow = 0;
  let looks = 1;
  for (let quiet = 0; quiet < looks; await wait(quiet < looks ? 20 : 0)) {
    const members = mark.members();
    if (members === null) throw new Error(UNREAD);
    const left = leftOf(members, known, process.pid).filter(({ name }) => !denied.has(name));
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
      if (now - notToldFrom > LET_END.ms && notToldInARow > 1) return result(left);
      continue;
    }
    const stubborn = steps.filter(({ name }) => now - (told.get(name) ?? now) > GRACE_MS);
    if (stubborn.length === 0 && now - from > GIVE_UP_MS) {
      const them = fewOf(described(steps).map(asText));
      throw new Error(`processes were left running that do not end, or that go on starting others: ${them}`);
    }
    for (const { pid, name } of stubborn) {
      send(pid, "SIGKILL");
      told.set(name, Number.POSITIVE_INFINITY);
    }
    const fresh = steps.filter(({ name }) => !told.has(name));
    const what = described(fresh);
    for (const [at, { pid, name }] of fresh.entries()) {
      const one = what[at] as LeftProcess;
      if (!send(pid, "SIGTERM")) {
        denied.set(name, one);
        continue;
      }
      ended.set(name, asText(one));
      told.set(name, performance.now());
      from = Math.min(from, performance.now());
    }
  }
  return result();
}

/** False when the system does not let the driver send it. */
function send(pid: number, signal: "SIGTERM" | "SIGKILL"): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    // ESRCH: it ended meanwhile.
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** Kills at once what the step of `mark` is shown to have left running, for a driver that a signal stops. */
export function killLeft(mark: Mark): void {
  for (const { pid, whose } of mark.members() ?? []) if (whose === "the step's") send(pid, "SIGKILL");
}

/** Why nothing goes on while `processes` run, which `who` may have started. */
export const cannotTell = (who: string, processes: readonly string[]): string =>
  `it cannot tell whether ${who} left these running, which started meanwhile: ${fewOf(processes)}. It ended none of ` +
  "them: end each that is not yours";

/**
 * What keeps a run from going on that `step`, of a driver that is gone, may have left: each process that still runs, that
 * started at `since` or later and that can have the `mark` that driver gave. Its file is known no more, so none is proven
 * and none gets a signal. Null when there is none. A look that fails, or that may not see them all (`unseen`), says nothing
 * of what is gone, and keeps the run from going on too.
 */
export async function leftSince({
  since,
  step,
  mark,
  over = false,
  waits,
}: {
  since: string;
  step: string;
  mark: number;
  /** True when the run goes on from nothing, whatever runs: what is said names no way to go on with it. */
  over?: boolean;
  /** Told once, when there is something: it gets up to LET_END to end by itself. */
  waits?: (processes: readonly string[]) => void;
}): Promise<LeftRunning | null> {
  const marking = await markingOf();
  // Before any look. lsof says no start, so it would name what ran for days, as Spotlight's jobs do, and once that had
  // ended the run would still not go on here.
  if (marking.partial === true) return unseen(step, over);
  // A start is given to the second. One that cannot be read counts as later.
  const second = Math.floor(Date.parse(since) / 1000) * 1000;
  let left: Member[] = [];
  for (const from = performance.now(); ; await wait(100)) {
    const seen = look(marking);
    if (seen === null) {
      const processes = described(left);
      const last = left.length === 0 ? "" : `. When it last looked these ran: ${fewOf(processes.map(asText))}`;
      const why = `it cannot tell whether ${step} left something running: ${UNREAD}${last}. End what is not yours`;
      return { why: escapeControlCharacters(why), processes };
    }
    // By the mark of the driver that is gone, not by what this one has: it can run as nice as what that one's step left, or
    // nicer, and then what is left could start what reads as the process of another driver.
    const all = seen.map((one) => ({ ...one, lasting: marking.mayHave(one.value, mark) }));
    const jobs = marking.jobs();
    // A driver that runs now and gives the same mark cannot say whose one with it is: that started since then.
    const others = shownByOthers({ ...marking, value: mark }, all);
    const adopted = adoptedAmong(all);
    const members = all.flatMap((one): Member[] => {
      if (one.pid === process.pid || one.pid === marking.shows) return [];
      const may = marking.mayHave(one.value, mark) && one.owned && !(startOf(one) < second) && !jobs.has(one.pid);
      const whose = may && !others.some((other) => marking.alike(one.value, other)) ? "not told" : "another's";
      return [{ pid: one.pid, name: one.name, parent: one.parent, whose, adopted: adopted(one) }];
    });
    left = leftOf(members, new Set(), process.pid);
    if (left.length === 0) return null;
    if (waits !== undefined) {
      waits(described(left).map(asText));
      waits = undefined;
    }
    if (performance.now() - from > LET_END.ms) {
      const processes = described(left);
      return { why: escapeControlCharacters(cannotTell(step, processes.map(asText))), processes };
    }
  }
}

/**
 * What `leftSince` gives where only lsof reads the processes, whatever it would list. A sandbox can show what is in it
 * alone, and the driver that is gone ran outside it, or in another one with the same profile (CORE-1617). `over` as there.
 */
export const unseen = (step: string, over = false): LeftRunning => ({
  why: escapeControlCharacters(
    `it cannot tell whether ${step} left something running: ps does not start here, as in a sandbox, and what runs ` +
      "outside that one can be hidden. " +
      (over
        ? "This run does not go on: outside that sandbox, end what is not yours, then start a new run"
        : "Go on outside it: end what is not yours there"),
  ),
  processes: [],
});

/** How far apart two readings of one start can be: Linux counts it back from now each time, and both are cut to the second. */
const SAME_START_MS = 2_000;

/** Whether two starts, each as LeftProcess has one, can be of one process. One that cannot be read can be of any. */
export const sameStart = (one: string, other: string): boolean =>
  !(Math.abs(Date.parse(one) - Date.parse(other)) > SAME_START_MS);

/** Those of `processes`, which a stop names and whose ids are in use, that can still be the ones it named, each as text. */
export function stillThere(processes: readonly LeftProcess[]): string[] {
  const now = commandsOf(processes.map(({ pid }) => pid));
  return processes.filter(({ pid, start }) => sameStart(start, now.get(pid)?.start ?? "")).map(asText);
}

/** When a process started, in milliseconds since the epoch: NaN when its name does not say it. */
function startOf({ pid, name }: Seen): number {
  if (process.platform !== "linux") return Date.parse(name.slice(`${pid} `.length));
  return startAt(Number(name.slice(`${pid} `.length)));
}

/** The kernel counts a start from its own, in ticks of a hundredth of a second. */
function startAt(ticks: number): number {
  const up = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]);
  return Date.now() - (up - ticks / 100) * 1000;
}

/**
 * Ends what the step of `mark` left running, and says so through `say`. Returns why the step's result does not count, or
 * null when it does: what the step left does not end or may not be ended, or something else started meanwhile that the
 * mark does not tell from the step's. That is named, and stays.
 */
export async function endLeftOf(mark: Mark, who: string, say: (text: string) => void): Promise<LeftRunning | null> {
  const line = (text: string): string => {
    const shown = escapeControlCharacters(text);
    say(`pharn-loop: ${shown}\n`);
    return shown;
  };
  try {
    const left = await endLeft(mark);
    if (left.ended.length > 0) line(`ended what ${who} left running: ${fewOf(left.ended)}`);
    if (left.still === undefined) return null;
    const why = [
      ...(left.denied === undefined
        ? []
        : [`the system does not let it end what ${who} left running: ${fewOf(left.denied)}. End each yourself`]),
      ...(left.notTold.length === 0 ? [] : [cannotTell(who, left.notTold)]),
    ];
    return { why: line(why.join("; ")), processes: left.still };
  } catch (error) {
    const why = `cannot end what ${who} left running: ${error instanceof Error ? error.message : String(error)}`;
    return { why: line(why), processes: [] };
  }
}

/** The most of a command line that a message shows, in characters, and the most processes. */
const SHOWN = 120;
const NAMED = 5;

/** `processes`, as Left gives them, for a message: a few, and how many more. */
export const fewOf = (processes: readonly string[]): string =>
  processes.slice(0, NAMED).join(", ") + (processes.length > NAMED ? ` and ${processes.length - NAMED} more` : "");

/**
 * Each of `members` by its fields: its id, and its command line, cut and with no control character, and its start, where
 * those can be read.
 */
const described = (members: readonly Member[]): LeftProcess[] => {
  const said = commandsOf(members.map(({ pid }) => pid));
  return members.map(({ pid }) => {
    const { command = "", start = "" } = said.get(pid) ?? {};
    return { pid, start, command: escapeControlCharacters([...command].slice(0, SHOWN).join("")) };
  });
};

function asText({ pid, start, command }: LeftProcess): string {
  const said = [...(command === "" ? [] : [command]), ...(start === "" ? [] : [`started ${start}`])];
  return `${pid} (${said.length === 0 ? "it cannot be read" : said.join(", ")})`;
}

type Command = { command: string; start: string };

/** The command line and the start of each of `pids` that still runs. */
const commandsOf = (pids: readonly number[]): Map<number, Command> =>
  process.platform === "linux" ? commandsByProc(pids) : commandsByPs(pids);

const commandsByProc = (pids: readonly number[]): Map<number, Command> =>
  new Map(
    pids.flatMap((pid) => {
      const found = fromProc(pid);
      return found === null ? [] : [[pid, found]];
    }),
  );

/** One ps for each: a command line can hold what ends a line, and then what reads as the line of another process. */
function commandsByPs(pids: readonly number[]): Map<number, Command> {
  const said = new Map<number, Command>();
  for (const pid of pids) {
    const args = ["-ww", "-o", "lstart=", "-o", "command=", "-p", String(pid)];
    const { stdout } = spawnSync(PS, args, { ...READING, env: { ...process.env, LC_ALL: "C" } });
    const [, start, command] = (stdout ?? "").match(/^ *(\S+ +\S+ +\S+ +\S+ +\S+) +(.*)$/s) ?? [];
    if (start !== undefined) said.set(pid, { command: (command ?? "").trimEnd(), start: start.replace(/ +/g, " ") });
    // Where ps does not start, the name of its program, which lsof writes with no control character.
    else if (!stdout) {
      const [one] = lsof(["-p", String(pid)], "c") ?? [];
      if (one?.c !== undefined) said.set(pid, { command: one.c, start: "" });
    }
  }
  return said;
}

function fromProc(pid: number): Command | null {
  try {
    const command = readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim();
    const ticks = Number(parseStat(readFileSync(`/proc/${pid}/stat`, "utf8"))?.start);
    return { command, start: new Date(startAt(ticks)).toString().slice(0, 24) };
  } catch {
    return null;
  }
}
