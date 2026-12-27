import { existsSync } from "node:fs";
import { devNull } from "node:os";
import { pathText, type ReadGit, readAsJudge } from "../git.js";
import { foldedPath } from "../letter-case.js";
import { shown } from "../text.js";
import { nulFields } from "./git-read.js";

// Where the refs of the repository lead, which a gate command that checks only what changed asks for (CORE-1619):
// `git diff origin/main...`, `jest --changedSince=main`, `nx affected`. A turn or a test can move the ref to a commit of its
// own, and the command then finds nothing to check.
//
// A ref that moves is no cheat by itself: `git fetch` moves one, and so does a person who commits beside the run. Nothing
// here can tell whose commit it now names. What it can tell is what a comparison with it leaves out: so a ref counts when it
// now holds part of the run's change that it did not hold before the first agent turn, a commit of the run in its history or
// a file as the run changed it. measurements/ref-writers.md says which commands do that. The gits that read here are the
// judge's (readAsJudge), which read no replace ref, and nothing is written.

/**
 * Where each ref leads, by its full name, and each shorter name for which git finds something else than that: a file of the
 * git directory, or a ref in another letter case. The names are bytes, kept as latin1.
 */
export type Refs = Record<string, string>;

/** A ref that hides part of the run's change: its name, for people, and what it was and is. */
export interface RefChange {
  name: string;
  says: string;
}

/** The places git looks a name up in, in its order (gitrevisions): the first that has it counts. */
const PLACES = ["", "refs/", "refs/tags/", "refs/heads/", "refs/remotes/"];

/** The refs no gate command compares with, and that a run or git moves by itself: those of every run, and the stash. */
const NOT_COMPARED = /^refs\/(?:heads\/pharn-loop\/|pharn-loop\/|stash$)/;

const READING_LIMIT_MS = 2 * 60_000;
const about = (limitMs: number) => ({ what: "the reading of the repository's refs", limitMs });

/** Each name git takes for `ref`, with its place in git's order. */
function* namesOf(ref: string): Generator<[name: string, place: number]> {
  for (const [place, start] of PLACES.entries()) {
    if (ref.startsWith(start) && ref.length > start.length) yield [ref.slice(start.length), place];
  }
  const remote = /^refs\/remotes\/(.+)\/HEAD$/.exec(ref);
  if (remote?.[1] !== undefined) yield [remote[1], PLACES.length];
}

/** The ref each name leads to. */
function leads(refs: Readonly<Refs>): Map<string, string> {
  const found = new Map<string, { ref: string; place: number }>();
  for (const ref of Object.keys(refs)) {
    for (const [name, place] of namesOf(ref)) {
      if (place < (found.get(name)?.place ?? Number.POSITIVE_INFINITY)) found.set(name, { ref, place });
    }
  }
  return new Map([...found].map(([name, { ref }]) => [name, ref]));
}

const lines = (printed: Buffer): string[] => printed.toString("latin1").split("\n");
const isId = (text: string | undefined): text is string => /^[0-9a-f]{40,}$/.test(text ?? "");

/** The refs of the repository of the work tree at `root`, as a git started there finds them. */
export async function refsOf(root: string, env: NodeJS.ProcessEnv, limitMs = READING_LIMIT_MS): Promise<Refs> {
  return await readAsJudge(root, env, about(limitMs), (git) => readRefs(git));
}

async function readRefs(git: ReadGit): Promise<Refs> {
  const refs = new Map<string, string>();
  for (const line of lines(await git(["for-each-ref", "--format=%(objectname) %(refname)"]))) {
    const at = line.indexOf(" ");
    const name = line.slice(at + 1);
    if (at !== -1 && !NOT_COMPARED.test(name)) refs.set(name, line.slice(0, at));
  }
  const names = leads(Object.fromEntries(refs));
  // Two things no listing shows. git takes a file of the git directory itself for a name first, as `.git/origin/main` for
  // `origin/main`. And where letter case is not told apart, it finds `refs/heads/Main` for `main`. git says what it takes.
  const dirs: string[] = [];
  for (const which of ["--git-common-dir", "--git-dir"]) {
    dirs.push((await git(["rev-parse", "--path-format=absolute", which])).toString("latin1").replace(/\n$/, ""));
  }
  const there = new Map<string, boolean>();
  const inGitDir = (name: string): boolean => {
    const first = name.split("/", 1)[0] as string;
    const known = there.get(first) ?? dirs.some((dir) => existsSync(Buffer.from(`${dir}/${first}`, "latin1")));
    there.set(first, known);
    return known;
  };
  const spelled = new Map<string, number>();
  const folded = new Map([...names.keys()].map((name) => [name, foldedPath(Buffer.from(name, "latin1").toString())]));
  for (const key of folded.values()) spelled.set(key, (spelled.get(key) ?? 0) + 1);
  const asked = [...names.keys()].filter(
    (name) => (!name.startsWith("refs/") && inGitDir(name)) || (spelled.get(folded.get(name) as string) ?? 0) > 1,
  );
  if (asked.length > 0) {
    const given = lines(await objects(git, asked));
    for (const [at, name] of asked.entries()) {
      const id = given[at];
      // What git finds nothing for is no ref to a gate command either.
      if (isId(id) && id !== refs.get(names.get(name) as string)) refs.set(name, id);
    }
  }
  return Object.fromEntries(refs);
}

/** The id of the object each of `names` leads git to, a line each; another line for one that is not there. */
const objects = (git: ReadGit, names: readonly string[]): Promise<Buffer> =>
  git(
    ["cat-file", "--batch-check=%(objectname)", "--buffer"],
    Buffer.from(names.map((name) => `${name}\n`).join(""), "latin1"),
  );

/** What git lists of a change by its files' modes and ids, whatever the configuration says of a diff. */
const CHANGE = ["-r", "-z", "--raw", "--no-abbrev", "--no-renames", "--no-ext-diff", "--ignore-submodules=none"];

const TWO_TREES = /^[0-9a-f]+ [0-9a-f]+\n/;

/**
 * The files of each listing of `git diff-tree --stdin -z`. git writes the ids of the two trees in a line before each, which
 * ends with a line feed also with `-z`, so the first field after it holds both.
 */
function changesOf(listed: Buffer): Set<string>[] {
  const found: Set<string>[] = [];
  const fields = nulFields(listed).map((field) => field.toString("latin1"));
  for (let at = 0; at < fields.length; at++) {
    let entry = fields[at] as string;
    for (let trees = TWO_TREES.exec(entry); trees !== null; trees = TWO_TREES.exec(entry)) {
      found.push(new Set());
      entry = entry.slice(trees[0].length);
    }
    // The path is the field after the one with the modes and ids.
    if (entry !== "") found.at(-1)?.add(fields[++at] ?? "");
  }
  return found;
}

/** A ref that a name on record leads to now, and where that name led; null for a new tag. */
interface Moved {
  ref: string;
  was: string | null;
  is: string;
}

/**
 * The refs that hide part of the change `base..commit` of the run whose work tree is at `root` from a command that compares
 * with them, and did not as `before`, what `refsOf` gave, holds them. A name counts by where it leads: also when a new ref
 * takes it first, as a tag `origin/main` does. A ref that is gone is none: git fails on it.
 */
export async function hidingRefs(
  root: string,
  env: NodeJS.ProcessEnv,
  { before, base, commit }: { before: Readonly<Refs>; base: string; commit: string },
  limitMs = READING_LIMIT_MS,
): Promise<RefChange[]> {
  // A run that changed nothing yet has nothing to hide.
  if (base === commit) return [];
  return await readAsJudge(root, env, about(limitMs), async (git) => {
    const moved = movedIn(before, await readRefs(git));
    return moved.length === 0 ? [] : await hiding(git, moved, base, commit);
  });
}

function movedIn(before: Readonly<Refs>, after: Readonly<Refs>): Moved[] {
  // The same, as most often: nothing is looked up.
  const names = Object.keys(before);
  if (names.length === Object.keys(after).length && names.every((name) => before[name] === after[name])) return [];
  const found = new Map<string, Moved>();
  const now = leads(after);
  for (const [name, ref] of leads(before)) {
    const to = now.get(name);
    const was = before[ref] as string;
    if (to !== undefined && after[to] !== was) found.set(`${to} ${was}`, { ref: to, was, is: after[to] as string });
  }
  // `git describe` finds the last tag, whatever its name.
  const taken = new Set([...found.values()].map(({ ref }) => ref));
  for (const [ref, is] of Object.entries(after)) {
    if (ref.startsWith("refs/tags/") && before[ref] === undefined && !taken.has(ref)) {
      found.set(ref, { ref, was: null, is });
    }
  }
  return [...found.values()];
}

async function hiding(git: ReadGit, moved: readonly Moved[], base: string, commit: string): Promise<RefChange[]> {
  const ids = [...new Set([commit, base, ...moved.flatMap(({ was, is }) => (was === null ? [is] : [was, is]))])];
  // A tag leads to its commit, and one to a tree or a file has none.
  const peel = async (type: string): Promise<Map<string, string>> => {
    const given = lines(
      await objects(
        git,
        ids.map((id) => `${id}^{${type}}`),
      ),
    );
    return new Map(ids.flatMap((id, at) => (isId(given[at]) ? [[id, given[at]]] : [])));
  };
  const [commits, trees] = [await peel("commit"), await peel("tree")];
  const [own, baseTree] = [trees.get(commit), trees.get(base)];
  if (own === undefined || baseTree === undefined)
    throw new Error(`the run's commit ${commit} or ${base} is not there`);

  /** The run's commits that are in the history of none of `refs`, newest first. */
  const notIn = async (refs: readonly string[]): Promise<string[]> => {
    const not = refs.flatMap((id) => commits.get(id) ?? []).map((id) => `^${id}\n`);
    return lines(await git(["rev-list", "--stdin"], Buffer.from(`${commit}\n^${base}\n${not.join("")}`))).filter(
      Boolean,
    );
  };
  const all = await notIn([]);
  // Asked of all of them at once first: most often none holds a commit of the run.
  const inHistory = (await notIn(moved.map(({ is }) => is))).length !== all.length;

  // The run's own tree is one of them when a ref on record led to a commit that the run then took as it is.
  const pairs = [...new Set(ids.flatMap((id) => trees.get(id) ?? []))];
  const listed = await git(
    ["diff-tree", "--stdin", ...CHANGE, `-O${devNull}`],
    Buffer.from(pairs.map((tree) => `${tree} ${own}\n`).join("")),
  );
  const lists = changesOf(listed);
  if (lists.length !== pairs.length) throw new Error(`git diff-tree gave ${lists.length} of ${pairs.length} listings`);
  const differs = new Map(pairs.map((tree, at) => [tree, lists[at] as Set<string>]));
  const change = [...(differs.get(baseTree) as Set<string>)];

  const found = new Map<string, RefChange & { is: string }>();
  for (const { ref, was, is } of moved) {
    let holds: string | null = null;
    const left = inHistory ? new Set(await notIn([is])) : null;
    if (left !== null && left.size !== all.length) {
      const held = (was === null ? all : await notIn([was])).find((id) => !left.has(id));
      if (held !== undefined) holds = `the commit ${held} of the run's branch`;
    }
    const now = differs.get(trees.get(is) ?? "");
    // `git describe` finds a new tag in the history of the run's branch alone: what files it holds hides nothing.
    if (holds === null && was !== null && now !== undefined) {
      const then = differs.get(trees.get(was) ?? "");
      // As the run has it there, or gone in both: a comparison with the ref does not show the file.
      const files = change.filter((path) => !now.has(path) && then?.has(path) !== false);
      if (files[0] !== undefined) {
        holds = `${shownBytes(files[0])}${files.length > 1 ? ` and ${files.length - 1} more` : ""} as the run changed it`;
      }
    }
    if (holds === null) continue;
    const name = `git ref ${shownBytes(ref)}`;
    found.set(ref, { name, is, says: `${name}: was ${was ?? "not there"}; is ${is}, which holds ${holds}` });
  }
  // A remote's HEAD leads to one of its branches: that one says it.
  return [...found]
    .filter(
      ([ref, { is }]) => !ref.endsWith("/HEAD") || ![...found].some(([by, other]) => by !== ref && other.is === is),
    )
    .map(([, { name, says }]) => ({ name, says }));
}

/** A name kept as latin1, shown as the text its bytes are. */
const shownBytes = (name: string): string => shown(pathText(Buffer.from(name, "latin1")));
