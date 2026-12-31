import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isRunId } from "./driver/run-id.js";
import { makeDirDurably, readRegularFile, replaceFile } from "./driver/run-store.js";
import { checkEarlierRefs, checkRefs, type EarlierRef } from "./driver/state.js";
import { type FoundRefs, movedByRuns, type Refs } from "./gate/refs.js";
import { ownLine } from "./text.js";

// Where a run found the refs of the repository, kept for the next `run` (CORE-1661).
//
// Why: a run records them just before its first agent turn, so a ref that a turn of an earlier run moved would count as the
// person's. The refs a run left holding part of its change have the next one refused (left-settings.ts), but a turn can take
// that change back, a process it left can move the ref once the run has stopped, and a ref can show only later. So a run keeps
// where each ref was, and the next one holds its own change against that too. It refuses nothing for a ref that only moved, as
// `git fetch` moves one, and says nothing of it: a person moves them all the time.
//
// What the next run takes over: each name that does not lead where this run found it, but for one whose ref moved again, or was
// removed, once nothing of this run could do that (`after`): a person did. It hands that on in turn, so a run between two
// others hides nothing.
//
// When it goes: once a later run holds what is in it and has its own on the disk, just before that one's first agent turn. So
// the last run of a repository leaves one, also when no ref moved: a tag that a turn left in packed-refs behind an empty file of
// its name shows only once a person removes that file. `git-settings accept` writes it anew, with each ref where the person took
// it, and does not remove it, for the same reason.
//
// Where: `<run id>.refs.json` beside the run's seal and what left-settings.ts keeps, which says what cannot be stopped there.

/** The version of the file's form, and of what `refsOf` gives. */
const VERSION = 1;

/** What a file of this kind has after the run's id. A run's seal has no such name, and the run store lists none of these. */
const END = ".refs.json";

export interface LeftRefs {
  /** Keeps for run `id` where it found the refs. Called again, it writes the same again. Rejects when it cannot. */
  open: (id: string, found: Pick<FoundRefs, "before" | "earlier">) => Promise<void>;
  /**
   * Adds to what `open` kept where each ref leads now that the run has ended, null when something of it may still move one or
   * nobody can say. Never rejects.
   */
  close: (id: string, after: Refs | null) => Promise<void>;
  /**
   * What run `own`, which found the refs as `now`, holds its change against besides: the names that another run, one that goes
   * on too, can have moved a ref of. `handedOn` is called once `open` has kept that for `own`, and removes what is in it now, but not
   * what a run that goes on keeps: `atRest` does what it is given for a run that no driver works on, or begins to meanwhile.
   * Rejects when one of the files cannot be read.
   */
  takeOver: (
    own: string,
    now: Refs,
    atRest: (id: string, does: () => void) => void,
  ) => Promise<{ earlier: EarlierRef[]; handedOn: () => void }>;
  /** The runs that kept something, oldest first. Throws when nothing can say so. */
  runs: () => string[];
  /** What run `id` kept, or null when it kept nothing. Throws when that cannot be read. */
  found: (id: string) => FoundRefs | null;
  /**
   * What each run kept, oldest first, for the names in it, which git is then asked for. One that cannot be read is left out, and
   * all of them where nobody may list them: `run` refuses for those by itself.
   */
  known: () => FoundRefs[];
  /** Keeps `found` for run `id` in place of what it kept, whatever is there. */
  write: (id: string, found: FoundRefs) => void;
}

/** What the runs of a repository keep of its refs in `dir` (keptDir). `say` is told why the next run knows less of them. */
export function leftRefs(dir: string, say: (text: string) => void = () => {}): LeftRefs {
  const pathOf = (id: string): string => {
    if (!isRunId(id)) throw new Error(`not a run id: ${JSON.stringify(id)}`);
    return join(dir, `${id}${END}`);
  };
  const write = (id: string, found: FoundRefs): void => {
    makeDirDurably(dir);
    const path = pathOf(id);
    const text = `${JSON.stringify({ version: VERSION, run: id, ...found })}\n`;
    try {
      replaceFile(path, text, true);
    } catch (error) {
      // A turn can have put a directory in its place, over which nothing is renamed.
      if (!["EISDIR", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      drop(id);
      replaceFile(path, text, true);
    }
  };
  const bytesOf = (id: string): string | null => {
    try {
      return readRegularFile(pathOf(id)).toString("utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  };
  const parse = (id: string, bytes: string): FoundRefs => {
    try {
      const { version, run, before, earlier, after } = JSON.parse(bytes);
      if (version !== VERSION || run !== id) throw new Error("another form");
      checkRefs(before, "before");
      checkEarlierRefs(earlier, "earlier");
      if (after !== null) checkRefs(after, "after");
      return { before, earlier, after };
    } catch {
      throw new Error(`${pathOf(id)} is not one this pharn-loop writes`);
    }
  };
  const drop = (id: string): void => rmSync(pathOf(id), { force: true, recursive: true });
  const runs = (): string[] => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (error) {
      // As left-settings.ts takes it: any other failure is not taken for none.
      const { code } = error as NodeJS.ErrnoException;
      if (code === "ENOENT" || code === "ENOTDIR") return [];
      throw error;
    }
    return names
      .filter((name) => name.endsWith(END))
      .map((name) => name.slice(0, -END.length))
      .filter(isRunId)
      .sort();
  };
  const found = (id: string): FoundRefs | null => {
    const bytes = bytesOf(id);
    return bytes === null ? null : parse(id, bytes);
  };
  /** What this process opened. */
  const opened = new Map<string, FoundRefs>();

  return {
    open: async (id, { before, earlier }) => {
      const found: FoundRefs = { before, earlier: [...earlier], after: null };
      write(id, found);
      opened.set(id, found);
    },
    close: async (id, after) => {
      try {
        const found = opened.get(id);
        if (found === undefined) throw new Error("this run kept none");
        write(id, { ...found, after });
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        say(ownLine(`cannot keep where the refs led when this run ended, for the next run: ${why}`));
      }
    },
    takeOver: async (own, now, atRest) => {
      const read = new Map<string, string>();
      // One that is gone since it was listed was taken over by another run, which wrote its own first: that is there by now.
      // So the list is read again until each one on it was read.
      for (let ids = runs(); ids.some((id) => id !== own && !read.has(id)); ids = runs()) {
        for (const id of ids) {
          const bytes = id === own || read.has(id) ? null : bytesOf(id);
          if (bytes !== null) read.set(id, bytes);
        }
      }
      const others = [...read].sort(([a], [b]) => (a < b ? -1 : 1));
      return {
        earlier: movedByRuns(
          others.map(([id, bytes]) => parse(id, bytes)),
          now,
        ),
        handedOn: () => {
          for (const [id, bytes] of others) {
            // One written since, or that nobody can read any more, holds what this run did not read: the next one asks of it.
            try {
              atRest(id, () => {
                if (bytesOf(id) === bytes) drop(id);
              });
            } catch {}
          }
        },
      };
    },
    runs,
    found,
    known: () => {
      const read = (id: string): FoundRefs[] => {
        try {
          return [found(id) ?? []].flat();
        } catch {
          return [];
        }
      };
      try {
        return runs().flatMap(read);
      } catch {
        return [];
      }
    },
    write,
  };
}
