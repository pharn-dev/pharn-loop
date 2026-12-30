import { devNull } from "node:os";
import { pathText, type ReadGit, readAsJudge } from "../git.js";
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
 * Where each ref leads, by its full name, and each name for which git finds something else than the listing says: a file of
 * the git directory, or a ref in another letter case. The names are bytes, kept as latin1.
 */
export type Refs = Record<string, string>;

/** A ref that hides part of the run's change: its name, for people, and what it was and is. */
export interface RefChange {
  name: string;
  says: string;
}

/** The same with what finds it again: the ref, or the name git finds it by, as latin1, and the id it leads to. */
export interface LeftRef extends RefChange {
  ref: string;
  is: string;
}

/** The places git looks a name up in, in its order (gitrevisions): the first that has it counts. */
const PLACES = ["", "refs/", "refs/tags/", "refs/heads/", "refs/remotes/"];

/**
 * The refs no gate command compares with: those of every run and the stash, which a run or git moves by itself, and the
 * replace refs, which are held against the record of the git settings (git-settings.ts).
 */
const NOT_COMPARED = /^refs\/(?:heads\/pharn-loop\/|pharn-loop\/|replace\/|stash$)/;

/**
 * The names a tool asks for though no ref had them: `turbo --affected` compares with `main`, or with `master` when there is no
 * `main`, and a script with `main` when there is no `origin/main`. So a new ref of such a name counts. Not `origin/HEAD`: a
 * fetch makes it where it is missing (git 2.48), also when it leads to what the turn merged from the record.
 */
const ASKED_BY_DEFAULT = ["main", "master", "origin/main", "origin/master"];

/**
 * The names git finds a ref of its own for, which it moves by itself: the run's HEAD, which each turn moves, what git notes of
 * a reset, a fetch, a merge or a rebase, and the stash. A branch or a tag may have one of these names too.
 */
const MOVED_BY_GIT = [
  ...["HEAD", "@", "ORIG_HEAD", "FETCH_HEAD", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD"],
  ...["AUTO_MERGE", "stash"],
];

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
  return await readAsJudge(root, env, about(limitMs), (git) => readRefs(git, {}));
}

/**
 * The id that each ref of the repository of the work tree at `root` leads to, those of NOT_COMPARED too: also a commit that only
 * another run's branch holds is not the turn's own (CORE-1660).
 */
export async function refIds(root: string, env: NodeJS.ProcessEnv, limitMs = READING_LIMIT_MS): Promise<string[]> {
  const list = ["for-each-ref", "--format=%(objectname)"];
  return lines(await readAsJudge(root, env, about(limitMs), (git) => git(list))).filter(isId);
}

/** The refs now, and what git finds now for each name that a ref of `record` had or that a tool asks for by itself. */
async function readRefs(git: ReadGit, record: Readonly<Refs>): Promise<Refs> {
  const refs = new Map<string, string>();
  for (const line of lines(await git(["for-each-ref", "--format=%(objectname) %(refname)"]))) {
    const at = line.indexOf(" ");
    const name = line.slice(at + 1);
    if (at !== -1 && !NOT_COMPARED.test(name)) refs.set(name, line.slice(0, at));
  }
  // git says what it finds for each name, as it does for a gate command. The listing alone does not: git takes a file of the
  // git directory for a name first, as `.git/origin/main` for `origin/main`; where letter case is not told apart it finds
  // `refs/heads/Main` for `main`, also once `main` is gone; and it looks a name up in a packed-refs file that is out of order
  // otherwise than it lists that file. The names a tool asks for by itself are asked too, since no ref has to have them.
  const names = new Map([...leads(record), ...leads(Object.fromEntries(refs))]);
  // Last, so that a ref is named by its full name where it has one.
  for (const name of ASKED_BY_DEFAULT) if (!names.has(name)) names.set(name, name);
  for (const name of MOVED_BY_GIT) names.delete(name);
  const asked = [...names.keys()];
  const given = lines(await objects(git, asked));
  for (const [at, name] of asked.entries()) {
    const id = given[at];
    // What git finds nothing for is no ref to a gate command either.
    if (isId(id) && id !== refs.get(names.get(name) as string)) refs.set(name, id);
  }
  return Object.fromEntries(refs);
}

/** The id of the object each of `names` leads git to, a line each; another line for one that is not there. */
const objects = (git: ReadGit, names: readonly string[]): Promise<Buffer> =>
  git(
    // The first place that has a name counts: git need not look in the others to warn of them.
    ["-c", "core.warnAmbiguousRefs=false", "cat-file", "--batch-check=%(objectname)", "--buffer"],
    Buffer.from(names.map((name) => `${name}\n`).join(""), "latin1"),
  );

/** What git lists of a change by its files' modes and ids, whatever the configuration says of a diff. */
const CHANGE = ["-r", "-z", "--raw", "--no-abbrev", "--no-renames", "--no-ext-diff", "--ignore-submodules=none"];

const TWO_TREES = /^[0-9a-f]+ [0-9a-f]+\n/;

/** The files that differ in a listing, each with whether it is of another type there: a symbolic link in place of a file. */
type Differing = Map<string, "otherwise" | "other type">;

/**
 * The files of each listing of `git diff-tree --stdin -z`. git writes the ids of the two trees in a line before each, which
 * ends with a line feed also with `-z`, so the first field after it holds both.
 */
function changesOf(listed: Buffer): Differing[] {
  const found: Differing[] = [];
  const fields = nulFields(listed).map((field) => field.toString("latin1"));
  for (let at = 0; at < fields.length; at++) {
    let entry = fields[at] as string;
    for (let trees = TWO_TREES.exec(entry); trees !== null; trees = TWO_TREES.exec(entry)) {
      found.push(new Map());
      entry = entry.slice(trees[0].length);
    }
    // The path is the field after the one with the modes, the ids and the status.
    if (entry !== "") found.at(-1)?.set(fields[++at] ?? "", entry.endsWith(" T") ? "other type" : "otherwise");
  }
  return found;
}

/**
 * A ref that a name on record leads to now, and where that name led, null when it led nowhere. `inHistory` is true for a new
 * tag, which `git describe` finds in the history of the run's branch alone: what files it holds hides nothing.
 */
interface Moved {
  ref: string;
  was: string | null;
  is: string;
  inHistory?: true;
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
): Promise<LeftRef[]> {
  // A run that changed nothing yet has nothing to hide.
  if (base === commit) return [];
  return await readAsJudge(root, env, about(limitMs), async (git) => {
    const moved = movedIn(before, await readRefs(git, before));
    return moved.length === 0 ? [] : withoutHeads(await hidingOf(git, moved, before, base, commit));
  });
}

/**
 * What the refs of the repository of the work tree at `root` are at a run's end, against `before`, what `refsOf` gave
 * (CORE-1611). `hiding` are those that hide part of its change `base..commit`, as `hidingRefs` gives them, and beside them
 * those that would once a person put others right (`behindIn`), and each remote's HEAD. `moved` is each one that leads
 * elsewhere, in words for people. A person moves them too, so no run stops for those. A new branch or tag is named only where
 * git takes it for a name on record. The refs that are neither, remote-tracking ones most often, are counted: a fetch moves
 * them all at once.
 */
export async function refsLeft(
  root: string,
  env: NodeJS.ProcessEnv,
  { before, base, commit }: { before: Readonly<Refs>; base: string; commit: string },
  limitMs = READING_LIMIT_MS,
): Promise<{ hiding: LeftRef[]; moved: string[] }> {
  return await readAsJudge(root, env, about(limitMs), async (git) => {
    const after = await readRefs(git, before);
    const elsewhere = movedIn(before, after);
    const all = base === commit ? [] : [...elsewhere, ...(await behindIn(git, before, after, elsewhere))];
    const hiding = all.length === 0 ? [] : await hidingOf(git, all, before, base, commit);
    const now = leads(after);
    const moved: string[] = [];
    let others = 0;
    for (const [name, was] of Object.entries(before)) {
      const to = now.get(name);
      const is = to === undefined ? undefined : after[to];
      if (is === was) continue;
      if (/^refs\/(?!heads\/|tags\/)/.test(name)) others++;
      else
        moved.push(
          `${shownBytes(name)} (was ${short(was)}, ${is === undefined ? "is not there now" : `is ${short(is)}`})`,
        );
    }
    for (const { ref, was, is } of elsewhere) {
      if (was === null || before[ref] !== undefined) continue;
      moved.push(
        `${shownBytes(ref)} (was not there, is ${short(is)}, and git takes it first for a name another ref had)`,
      );
    }
    if (others > 0)
      moved.push(`${others} other ref${others === 1 ? "" : "s"}, as git fetch moves remote-tracking ones`);
    return { hiding, moved };
  });
}

/** An id as a summary shows it, beside others. */
const short = (id: string): string => id.slice(0, 12);

/**
 * Those of `left`, refs that an earlier run stopped for, by which git in `cwd` still finds the commit that run left there:
 * by the ref itself, or by a shorter name of it. A turn can have left a file `.git/origin/main` at the same commit, which
 * only shows once the ref is put back.
 */
export async function stillThere(
  cwd: string,
  env: NodeJS.ProcessEnv,
  left: readonly LeftRef[],
  limitMs = READING_LIMIT_MS,
): Promise<LeftRef[]> {
  if (left.length === 0) return [];
  return await readAsJudge(cwd, env, about(limitMs), async (git) => {
    const asked = left.flatMap((one) =>
      [...namesOf(one.ref)].map(([name]) => ({ one, name })).filter(({ name }) => !MOVED_BY_GIT.includes(name)),
    );
    const given = lines(
      await objects(
        git,
        asked.map(({ name }) => name),
      ),
    );
    const found = new Map<LeftRef, string>();
    for (const [at, { one, name }] of asked.entries()) {
      if (given[at] === one.is && !found.has(one)) found.set(one, name);
    }
    return [...found].map(([one, name]) =>
      name === one.ref ? one : { ...one, says: `${one.says}; git still finds that for ${shownBytes(name)}` },
    );
  });
}

/**
 * `hiding` without a remote's HEAD that leads where another ref of them does, as to one of its branches: that one says it,
 * and putting that one back most often puts the HEAD right. For what a person has to do, and not for what they accept.
 */
export const withoutHeads = (hiding: readonly LeftRef[]): LeftRef[] =>
  hiding.filter(
    ({ ref, is }) => !ref.endsWith("/HEAD") || !hiding.some((other) => !other.ref.endsWith("/HEAD") && other.is === is),
  );

function movedIn(before: Readonly<Refs>, after: Readonly<Refs>): Moved[] {
  // The same, as most often: nothing is looked up.
  const names = Object.keys(before);
  if (names.length === Object.keys(after).length && names.every((name) => before[name] === after[name])) return [];
  const found = new Map<string, Moved>();
  const now = leads(after);
  const known = leads(before);
  for (const [name, ref] of known) {
    const to = now.get(name);
    const was = before[ref] as string;
    if (to !== undefined && after[to] !== was) found.set(`${to} ${was}`, { ref: to, was, is: after[to] as string });
  }
  for (const name of ASKED_BY_DEFAULT) {
    const ref = now.get(name);
    if (ref !== undefined && !known.has(name)) found.set(`${ref} `, { ref, was: null, is: after[ref] as string });
  }
  // `git describe` finds the last tag, whatever its name.
  const taken = new Set([...found.values()].map(({ ref }) => ref));
  for (const [ref, is] of Object.entries(after)) {
    if (ref.startsWith("refs/tags/") && before[ref] === undefined && !taken.has(ref)) {
      found.set(ref, { ref, was: null, is, inHistory: true });
    }
  }
  return [...found.values()];
}

/**
 * The refs that git would take for a name of `before`, or for one that a tool asks for, once those it takes first now were
 * put right or removed: those are in `moved`. A turn can leave a branch `origin/main` behind a tag of that name. git is
 * asked for each place it looks a name up in before the one that `before` found it at, so another letter case counts where the
 * file system does not tell them apart. Once the ref there moved or is gone, it is asked for the places after it too: a turn
 * can remove a tag `v1` and leave refs/v1 and a branch `v1`. One that is where `before` has it is a person's. And each new
 * HEAD of a remote that leads where no ref did: a tool asks for it only when it is there, and a fetch makes one, so no run
 * stops for it (CORE-1658).
 */
async function behindIn(
  git: ReadGit,
  before: Readonly<Refs>,
  after: Readonly<Refs>,
  moved: readonly Moved[],
): Promise<Moved[]> {
  const fresh = Object.keys(after).filter((ref) => before[ref] === undefined);
  if (fresh.length === 0) return [];
  const known = leads(before);
  // Two names can ask for one ref, as `v1` and `tags/v1` for refs/tags/v1: it is held against what each of them led to.
  const pair = (ref: string, was: string | null): string => `${ref} ${was}`;
  const asked = new Map<string, Pick<Moved, "ref" | "was">>();
  // The first place is a file of the git directory, which nothing stands before.
  const ask = (name: string, was: string | null, end?: number): void => {
    if (MOVED_BY_GIT.includes(name)) return;
    for (const start of PLACES.slice(1, end)) asked.set(pair(start + name, was), { ref: start + name, was });
  };
  for (const [ref, was] of Object.entries(before)) {
    const stays = after[ref] === was;
    for (const [name, place] of namesOf(ref)) if (known.get(name) === ref) ask(name, was, stays ? place : undefined);
  }
  for (const name of ASKED_BY_DEFAULT) if (!known.has(name)) ask(name, null);
  const all = [...asked.values()];
  const given = lines(
    await objects(
      git,
      all.map(({ ref }) => ref),
    ),
  );
  const held = new Set(Object.values(before));
  // A new tag that no name leads to is held for its history alone: behind another ref, what files it holds counts too.
  const taken = new Set(moved.flatMap(({ ref, was, inHistory }) => (inHistory === undefined ? [pair(ref, was)] : [])));
  const found = all.flatMap(({ ref, was }, at): Moved[] => {
    const is = given[at];
    return isId(is) && is !== was && is !== before[ref] && !taken.has(pair(ref, was)) ? [{ ref, was, is }] : [];
  });
  for (const ref of fresh) {
    const is = after[ref] as string;
    if (/^refs\/remotes\/.+\/HEAD$/.test(ref) && !held.has(is) && !taken.has(pair(ref, null)))
      found.push({ ref, was: null, is });
  }
  return found;
}

async function hidingOf(
  git: ReadGit,
  moved: readonly Moved[],
  before: Readonly<Refs>,
  base: string,
  commit: string,
): Promise<LeftRef[]> {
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
  const differs = new Map(pairs.map((tree, at) => [tree, lists[at] as Differing]));
  const change = [...(differs.get(baseTree) as Differing).keys()];
  // What a comparison with a ref shows of a file: nothing, that its type changed, which `--diff-filter=ACMR` leaves out, or all.
  const shows = (from: Differing | undefined, path: string): number =>
    from === undefined ? 2 : ["other type", "otherwise"].indexOf(from.get(path) ?? "") + 1;

  const found = new Map<string, LeftRef>();
  for (const { ref, was, is, inHistory: byHistory } of moved) {
    let holds: string | null = null;
    const left = inHistory ? new Set(await notIn([is])) : null;
    if (left !== null && left.size !== all.length) {
      const held = (was === null ? all : await notIn([was])).find((id) => !left.has(id));
      if (held !== undefined) holds = `the commit ${held} of the run's branch`;
    }
    const now = differs.get(trees.get(is) ?? "");
    if (holds === null && byHistory === undefined && now !== undefined) {
      const then = differs.get(trees.get(was ?? "") ?? "");
      // As the run has it there, or gone in both: a comparison with the ref does not show the file.
      const files = change.filter((path) => shows(now, path) < shows(then, path));
      if (files[0] !== undefined) {
        const how = now.has(files[0]) ? "as another type of file" : "as the run changed it";
        holds = `${shownBytes(files[0])}${files.length > 1 ? ` and ${files.length - 1} more` : ""} ${how}`;
      }
    }
    if (holds === null) continue;
    const name = `git ref ${shownBytes(ref)}`;
    // A person puts it back by this: one put where only its name led would stand before the ref that led there from then on,
    // and a branch behind a tag that is gone would be moved to where the tag led.
    const led = before[ref] ?? "not there";
    const from = was === null || was === led ? led : `${led}, and git found ${was} for its name`;
    found.set(ref, { ref, name, is, says: `${name}: was ${from}; is ${is}, which holds ${holds}` });
  }
  return [...found.values()];
}

/** A name kept as latin1, shown as the text its bytes are. */
const shownBytes = (name: string): string => shown(pathText(Buffer.from(name, "latin1")));
