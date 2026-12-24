import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

// The processes of the machine, read once at a time limit: killing a process group does not reach a process that its
// group's leader, or a child of it, started in a session of its own. Such a process is found by its parents instead. And
// the driver cannot kill a group it is in itself: what the first gits of `run` left running there is found by what ran
// before them.

/**
 * By its path, as process.ts starts /bin/sh: a `ps` an agent turn or a gate command puts in a directory of the PATH
 * would otherwise list the processes and say when each started (CORE-1358).
 */
export const PS = "/bin/ps";

export interface ProcessEntry {
  pid: number;
  parent: number;
  group: number;
  /** When it started, as the system reports it: with the id it names one process. */
  start: string;
}

/** Every process that runs now, from `/proc` or, where there is none, from `/bin/ps`. Empty when neither can be read. */
export function processTable(): ProcessEntry[] {
  const fromProc = procTable();
  return fromProc.length > 0 ? fromProc : psTable();
}

function procTable(): ProcessEntry[] {
  let names: string[];
  try {
    names = readdirSync("/proc");
  } catch {
    return [];
  }
  const entries: ProcessEntry[] = [];
  for (const name of names) {
    if (!/^[0-9]+$/.test(name)) continue;
    try {
      const entry = parseStat(readFileSync(`/proc/${name}/stat`, "utf8"));
      if (entry !== null) entries.push(entry);
    } catch {
      // It ended meanwhile.
    }
  }
  return entries;
}

/**
 * One `/proc/<pid>/stat`: field 4 is the parent, 5 the group and 22 the start. The fields are counted after the command
 * name, which is in parentheses and may hold spaces and parentheses.
 */
export function parseStat(text: string): ProcessEntry | null {
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  return entryOf(text.slice(0, text.indexOf(" ")), fields[1], fields[2], fields[19]);
}

export function psTable(): ProcessEntry[] {
  const ps = spawnSync(PS, ["-A", "-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "lstart="], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 64 * 1024 * 1024,
  });
  return ps.status === 0 ? parsePs(ps.stdout) : [];
}

/** The lines of `ps`: the id, the parent, the group, and a start that holds spaces. */
export function parsePs(text: string): ProcessEntry[] {
  return text
    .split("\n")
    .map((line) => {
      const [pid, parent, group, ...start] = line.trim().split(/\s+/);
      return entryOf(pid, parent, group, start.join(" "));
    })
    .filter((entry) => entry !== null);
}

function entryOf(pid?: string, parent?: string, group?: string, start?: string): ProcessEntry | null {
  const ids = [pid, parent, group].map((text) => (text !== undefined && /^[0-9]+$/.test(text) ? Number(text) : null));
  const [id, parentId, groupId] = ids;
  if (id == null || parentId == null || groupId == null || start === undefined || start === "") return null;
  return { pid: id, parent: parentId, group: groupId, start };
}

/**
 * The processes in `table` outside the group of `leader` that descend from it, or from one of `known`, which are
 * themselves included while they still run. `known` is what an earlier call found: once the leader has ended, its
 * children have another parent, and only their id and start still name them.
 */
export function escapedFrom(
  leader: number,
  table: readonly ProcessEntry[],
  known: readonly ProcessEntry[],
): ProcessEntry[] {
  const running = known.filter((entry) => table.some((now) => now.pid === entry.pid && now.start === entry.start));
  const family = new Set([leader, ...running.map((entry) => entry.pid)]);
  // A set iterates over what is added to it meanwhile, so this walks down to the last descendant.
  for (const parent of family) for (const entry of table) if (entry.parent === parent) family.add(entry.pid);
  return table.filter((entry) => family.has(entry.pid) && entry.group !== leader);
}

/**
 * The processes in `table` that a program which has ended left running in the process group of `driver` since `before`, an
 * earlier table: those of the group that `before` does not hold and that descend from no process of the group it holds.
 * So the job that started the driver, any other in its group, and what those started since, are none. Process 1 takes in
 * each process whose parent ended, so one it is the parent of counts, also in a container, where process 1 can be the
 * driver. Throws when one of the tables does not hold `driver` as the other does: nothing can be told by them then.
 */
export function leftInGroup(
  driver: number,
  before: readonly ProcessEntry[],
  table: readonly ProcessEntry[],
): ProcessEntry[] {
  const known = new Set(before.map(nameOf));
  const own = table.find((entry) => entry.pid === driver);
  if (own === undefined || !known.has(nameOf(own))) throw new Error("the processes that run cannot be read");
  const members = table.filter((entry) => entry.group === own.group);
  const others = new Set(members.filter((entry) => known.has(nameOf(entry)) && entry.pid !== 1).map(({ pid }) => pid));
  // A set iterates over what is added to it meanwhile, so this walks down to the last descendant.
  for (const parent of others) for (const entry of members) if (entry.parent === parent) others.add(entry.pid);
  return members.filter((entry) => !others.has(entry.pid) && !known.has(nameOf(entry)));
}

/** An id and a start, which together name one process. */
const nameOf = ({ pid, start }: ProcessEntry): string => `${pid} ${start}`;

/** How many times endLeftInGroup looks again for what the processes it killed started. */
const LOOKS = 20;

/**
 * Kills what leftInGroup finds, and what that started meanwhile, and returns how many processes that was. Throws when one
 * cannot be killed, when there are always more, and when the processes cannot be read.
 */
export function endLeftInGroup(before: readonly ProcessEntry[]): number {
  const killed = new Set<string>();
  for (let look = 0; look < LOOKS; look += 1) {
    // One that was killed can stay in the table until its parent reads its end.
    const left = leftInGroup(process.pid, before, processTable()).filter((entry) => !killed.has(nameOf(entry)));
    if (left.length === 0) return killed.size;
    for (const entry of left) {
      try {
        process.kill(entry.pid, "SIGKILL");
      } catch (error) {
        // ESRCH: it ended meanwhile.
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
      killed.add(nameOf(entry));
    }
  }
  throw new Error("a program that git started keeps starting processes");
}
