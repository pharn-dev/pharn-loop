import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  type Stats,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { isTime } from "./driver/state.js";
import { LOCATION_VARIABLES } from "./git.js";
import { guardOf, type RepositoryPlaces, repositoryKey } from "./worktree-path.js";

// A person's yes, given once, to runs of one repository on this host (CORE-1349): what `pharn-loop host accept` writes,
// `host revoke` removes, and `run` reads on a host when --accept-host-execution is not given.
//
// Where it is kept: `<account home>/.local/state/pharn-loop/host-execution/<repository>-<key>.json`. The repository must
// not choose that place, or it could ship the file and accept the host of everyone who clones it. So the home comes from
// the operating system's account (`userInfo`), never from HOME or XDG_STATE_HOME, which direnv or an agent's project
// settings can set; a place whose directory is inside the repository's work trees or its git directory does not count;
// and nothing counts while a variable that points git elsewhere is set, since git could then name an accepted
// repository and read the commit to run from another one.
//
// What it is tied to: the real path of the git common directory, its inode and its creation time. The worktrees of one
// repository share that directory. A clone, a copy and a moved repository have another path, and another repository made
// at the old path another inode or creation time.
//
// What it cannot tell: a person's yes from an agent's. And any code that runs as the user in no sandbox, the gate
// commands above all, can write the file (docs/LIMITS.md, "Where a run executes").

/** The version of the file's form. A file of any other is no acceptance. */
export const ACCEPTANCE_VERSION = 1;

/** The most bytes a record may have: one is a few hundred. */
export const MAX_ACCEPTANCE_BYTES = 64 * 1024;

/** The keys of a record, all of them, sorted. */
const KEYS = ["acceptedAt", "created", "inode", "repository", "version"];

/** The variables that point git at another repository. GIT_PREFIX only says where a git alias was started. */
const ELSEWHERE = LOCATION_VARIABLES.filter((name) => name !== "GIT_PREFIX");

/** What an acceptance is looked up by: the environment, the account's home directory, and the repository. */
export interface AcceptanceRequest {
  env: NodeJS.ProcessEnv;
  /** The home directory of the account, or null when the system names none. */
  home: string | null;
  repository: RepositoryPlaces;
}

/** The git common directory an acceptance is for. */
interface Identity {
  /** Its path, with symbolic links resolved and in the case the file system has. */
  repository: string;
  inode: string;
  /** When it was created, in nanoseconds. */
  created: string;
}

/** Where this repository's acceptance is kept, and what it must say. */
export interface AcceptancePlace {
  path: string;
  identity: Identity;
}

/** Why no acceptance can count here. */
export interface Refused {
  why: string;
}

/**
 * What `readAcceptance` found. `none` is what `recordAcceptance` tries to put right: nothing is recorded, when `why` is null, or
 * what is there does not count. `impossible` says why no acceptance can be recorded here.
 */
export type Acceptance =
  | { kind: "recorded"; at: string }
  | { kind: "none"; why: string | null }
  | { kind: "impossible"; why: string };

/** The home directory the operating system names for this account, or null. HOME is not read. */
export function accountHome(): string | null {
  try {
    const home = userInfo().homedir;
    return isAbsolute(home) ? home : null;
  } catch {
    return null;
  }
}

/** Where the repository's acceptance is kept, or why none can count here. Creates nothing. */
export function acceptancePlace(request: AcceptanceRequest): AcceptancePlace | Refused {
  const set = ELSEWHERE.find((name) => request.env[name] !== undefined);
  if (set !== undefined) return { why: `${set} is set, so git may read another repository than this directory's` };
  if (request.home === null) return { why: "the system names no home directory for this account" };
  let identity: Identity;
  try {
    identity = identityOf(request.repository.gitDir);
  } catch (error) {
    return { why: `cannot read the git directory ${request.repository.gitDir}: ${codeOf(error)}` };
  }
  if (BigInt(identity.created) <= 0n) {
    return {
      why: `the file system does not say when ${identity.repository} was created, so nothing can be tied to it`,
    };
  }
  const directory = join(request.home, ".local", "state", "pharn-loop", "host-execution");
  // The directory, not the file: a link at the file's own place is read as no acceptance, and `accept` replaces it.
  let inside: ReturnType<typeof guardOf>;
  try {
    inside = guardOf(directory, request.repository);
  } catch (error) {
    return { why: `cannot read ${directory}: ${codeOf(error)}` };
  }
  if (inside !== null) return { why: `its place ${directory} is inside ${inside.label} ${inside.dir}` };
  return { path: join(directory, `${repositoryKey(identity.repository)}.json`), identity };
}

/** The repository's acceptance, or why there is none that counts. Anything but a whole record of this form is none. */
export function readAcceptance(request: AcceptanceRequest): Acceptance {
  const place = acceptancePlace(request);
  return "why" in place ? { kind: "impossible", why: place.why } : readAt(place);
}

/**
 * Records that the person accepted, at `now`. An acceptance that counts already is kept as it is; anything else that is
 * at its place, but a directory, is replaced. The file is written whole beside its place and then renamed, and read
 * back: `recorded` says it counts.
 */
export function recordAcceptance(
  request: AcceptanceRequest,
  now: string,
): { kind: "recorded" | "already"; at: string; place: AcceptancePlace } | Refused {
  const place = acceptancePlace(request);
  if ("why" in place) return place;
  const before = readAt(place);
  if (before.kind === "recorded") return { kind: "already", at: before.at, place };
  if (before.kind === "impossible") return { why: before.why };
  const { path, identity } = place;
  const temporary = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const file = openSync(temporary, "wx", 0o600);
    try {
      const record = { version: ACCEPTANCE_VERSION, ...identity, acceptedAt: now };
      writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    renameSync(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // It was not made, or cannot be reached: the first error is the one that says why.
    }
    return { why: `cannot write ${path}: ${codeOf(error)}` };
  }
  const after = readAt(place);
  if (after.kind === "recorded") return { kind: "recorded", at: after.at, place };
  return { why: after.why ?? `${path} was removed as it was written` };
}

/**
 * Removes the repository's acceptance, whatever is in the file: `removed` is false when there was none. A symbolic link
 * there is removed, never followed.
 */
export function revokeAcceptance(request: AcceptanceRequest): { removed: boolean; place: AcceptancePlace } | Refused {
  const place = acceptancePlace(request);
  if ("why" in place) return place;
  try {
    unlinkSync(place.path);
    return { removed: true, place };
  } catch (error) {
    if (isAbsent(error)) return { removed: false, place };
    return { why: `cannot remove ${place.path}: ${codeOf(error)}` };
  }
}

function readAt({ path, identity }: AcceptancePlace): Acceptance {
  const none = (why: string | null): Acceptance => ({ kind: "none", why });
  let text: string;
  try {
    const directory = dirname(path);
    const loose = looseness(lstatSync(directory), directory, "directory");
    if (loose !== null) return { kind: "impossible", why: loose };
    // Not followed when it is a link, and not waited on when it is a pipe. What is checked is what is read.
    const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(file);
      // Nothing can be renamed over a directory. Anything else at the place is replaced.
      if (stat.isDirectory()) return { kind: "impossible", why: `${path} is a directory` };
      const problem = looseness(stat, path, "file");
      if (problem !== null) return none(problem);
      if (stat.size > MAX_ACCEPTANCE_BYTES) return none(`${path} is too large to be an acceptance`);
      text = readFileSync(file, "utf8");
    } finally {
      closeSync(file);
    }
  } catch (error) {
    if (isAbsent(error)) return none(null);
    if (codeOf(error) === "ELOOP") return none(`${path} is a symbolic link`);
    return none(`cannot read ${path}: ${codeOf(error)}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return none(`${path} is damaged: it is not JSON`);
  }
  if (typeof value !== "object" || value === null) return none(`${path} is damaged: it is not an object`);
  const record = value as Record<string, unknown>;
  if (record.version !== ACCEPTANCE_VERSION || Object.keys(record).sort().join() !== KEYS.join()) {
    return none(`${path} is in a form this pharn-loop does not know`);
  }
  if (record.repository !== identity.repository) return none(`${path} was given for another repository`);
  if (record.inode !== identity.inode || record.created !== identity.created) {
    return none(`${path} was given for another git directory that was at ${identity.repository}`);
  }
  if (!isTime(record.acceptedAt)) return none(`${path} is damaged: acceptedAt is not a time`);
  return { kind: "recorded", at: record.acceptedAt };
}

/** Why what `stat` describes is not a `kind` that this user alone can write, or null when it is. */
function looseness(stat: Stats, path: string, kind: "file" | "directory"): string | null {
  if (!(kind === "file" ? stat.isFile() : stat.isDirectory())) return `${path} is not a ${kind}`;
  if (stat.uid !== process.geteuid?.()) return `${path} belongs to another user`;
  if ((stat.mode & 0o022) !== 0) {
    // `host accept` replaces such a file, and does not change a directory.
    return `other users can write ${path}${kind === "directory" ? ": remove their access with chmod go-w" : ""}`;
  }
  return null;
}

function identityOf(commonDir: string): Identity {
  const repository = realpathSync.native(commonDir);
  const stat = statSync(repository, { bigint: true });
  return { repository, inode: String(stat.ino), created: String(stat.birthtimeNs) };
}

/** True when nothing is at the path: it, or a directory above it, does not exist. */
function isAbsent(error: unknown): boolean {
  const code = codeOf(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

/** The code of a file system error, or its message when it has none. */
function codeOf(error: unknown): string {
  const { code, message } = error as NodeJS.ErrnoException;
  return code ?? message;
}
