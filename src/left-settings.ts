import { lstatSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { LeftRef } from "./driver/ports.js";
import { isRunId } from "./driver/run-id.js";
import { makeDirDurably, readRegularFile, replaceFile } from "./driver/run-store.js";
import { checkSettings, type GitSetting } from "./driver/state.js";
import { gitSettings, type SettingChange, settingChanges } from "./gate/git-settings.js";
import { stillThere } from "./gate/refs.js";
import { worktreeEnv } from "./git.js";
import { sealsDir } from "./run-seal.js";

// What a run found of the hooks and git settings that every worktree of the repository shares, kept for the next `run`
// (CORE-1608).
//
// Why: a run records them just before its first agent turn, so what an earlier run's turn left there would count as the
// person's. A run writes them here before that turn. The next `run` names what is not as this run found it, and refuses
// until a person undoes it or takes it as theirs (`pharn-loop git-settings accept`). It is held against what was there before
// the turn, not against what the run left: a hook that a turn wrote can change itself once the person's own git starts it.
//
// A run beside this one asks the same just before its own first turn, once it has read its record, and so while this one still
// goes on (CORE-1626): what a turn of this run set by then is in that record.
//
// A run that ends keeps there too the refs it left holding part of its change (CORE-1611): the next one would record them as
// a person's. Those are held against what the run left, and count while git still finds them there. A list of every ref that
// moved would have the next `run` refuse after each fetch and each commit of a person's.
//
// When it goes: once nothing of the run runs, a whole comparison finds nothing and none of those refs is there, or once a
// person took what they were shown. Nothing else removes it: not a step that was not compared, nor a list of what the run changed. A turn can hide one
// change behind another, as a hook in a directory that nobody may list, so such a list would not be whole.
//
// Where: `<run id>.git-settings.json` beside the run's seal (run-seal.ts), outside the repository, where an agent's sandbox
// does not let a command write. It is no part of the run's state: `clean` leaves it.
//
// What it cannot stop: code that runs as the user in no sandbox can remove or rewrite the file, as it can the seal. The driver
// writes it again from memory before each step and at the run's end, so that helps only one that ends the driver too.

/** The version of the file's form, and of what `gitSettings` gives: its names, and what each hash is of. */
export const KEPT_VERSION = 4;

/** True for one of the refs such a file keeps: an id, and no name with a line break, which git would take for two. */
const isLeftRef = (value: unknown): value is LeftRef => {
  const { ref, is, name, says } = (value ?? {}) as Record<string, unknown>;
  const texts = [ref, is, name, says].every((text) => typeof text === "string" && text !== "");
  return texts && !/[\n\0]/.test(ref as string) && /^[0-9a-f]{40,64}$/.test(is as string);
};

/** What a file of this kind has after the run's id. A run's seal has no such name, and the run store lists none of these. */
const END = ".git-settings.json";

interface Kept {
  version: typeof KEPT_VERSION;
  run: string;
  /** True once the run ended and nothing of it could still change them. False while it goes on, and when it was killed. */
  ended: boolean;
  /** What was there before the run's first agent turn. */
  before: Record<string, GitSetting>;
  /**
   * The refs that hid part of the run's change once it ended, or as it stopped for them; none before. "unreadable" when git
   * could not say which did.
   */
  refs: LeftRef[] | "unreadable";
}

export interface LeftSettings {
  /**
   * Keeps for run `id` what is there now, or what it kept already, when it goes on. Called again, it writes the same
   * again: a turn can have removed or rewritten the file. `refs` are those that hide part of the change of a run that is about
   * to stop for them, so that they are kept also when its driver is killed before `close`. Rejects when it cannot.
   */
  open: (id: string, refs?: readonly LeftRef[]) => Promise<void>;
  /**
   * Ends what `open` kept, with `refs`, those that hide part of the run's change: removes it when nothing differs and there
   * is none of those. `mayStillRun` says whether something of the run may still run, and so change them later: it then stays,
   * as it does with refs that nobody could read. True when nothing differs and nothing can change it later. Never rejects.
   */
  close: (id: string, mayStillRun: boolean, refs?: readonly LeftRef[] | "unreadable") => Promise<boolean>;
  /** The runs that kept something, oldest first. Throws when nothing can say so. */
  runs: () => string[];
  /** What run `id` kept, or null when it kept nothing. Throws when that cannot be read. */
  found: (id: string) => Pick<Kept, "ended" | "before" | "refs"> | null;
  /** Those of `refs`, what a run kept, by which git still finds what that run left there. Rejects when git cannot say. */
  refsThere: (refs: readonly LeftRef[]) => Promise<LeftRef[]>;
  /**
   * What is there now and is not as `before` holds it. Rejects when git cannot read the repository and, with `whole`, when
   * nobody may read or list something there: it would be named, and what it holds would not.
   */
  changes: (before: Record<string, GitSetting>, whole?: boolean) => Promise<SettingChange[]>;
  /**
   * All that is there now but what starts nothing, each in a line for people, for a person whose run's file cannot be read:
   * also each file that a setting or a variable names (CORE-1670). Rejects as `changes` with `whole`.
   */
  all: () => Promise<string[]>;
  /** Removes what run `id` kept, whatever is in its place. */
  drop: (id: string) => void;
}

/**
 * Where runs of the repository whose git common directory is `commonDir` keep them, under `home`: beside the seals. The path
 * is as it is on the disk: one that differs in case only is the same directory where the file system says so.
 */
export function keptDir(home: string, commonDir: string): string {
  return sealsDir(home, realpathSync.native(commonDir));
}

/**
 * What runs of the repository whose git common directory is `commonDir` keep in `dir` (keptDir). The hooks and settings are
 * those a git reads there with `env`. `say` is told why the next run will be refused though the run changed nothing.
 */
export function leftSettings(
  dir: string,
  commonDir: string,
  env: NodeJS.ProcessEnv,
  say: (text: string) => void = () => {},
): LeftSettings {
  const pathOf = (id: string): string => {
    if (!isRunId(id)) throw new Error(`not a run id: ${JSON.stringify(id)}`);
    return join(dir, `${id}${END}`);
  };
  const read = (before: Record<string, GitSetting> = {}, whole = false): Promise<Record<string, GitSetting>> =>
    gitSettings(commonDir, worktreeEnv(env), { shared: true, before, record: whole });
  const changes = async (before: Record<string, GitSetting>, whole = false): Promise<SettingChange[]> =>
    settingChanges(before, await read(before, whole));
  /** What this process opened. */
  const opened = new Map<string, Kept>();
  const write = (kept: Kept): void => {
    makeDirDurably(dir);
    // A turn can have put a directory in its place, over which nothing is renamed.
    if (lstatSync(pathOf(kept.run), { throwIfNoEntry: false })?.isDirectory()) drop(kept.run);
    replaceFile(pathOf(kept.run), `${JSON.stringify(kept)}\n`, true);
  };
  const found = (id: string): Kept | null => {
    let bytes: Buffer;
    try {
      bytes = readRegularFile(pathOf(id));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    // Another pharn-loop's: the one that wrote it says what its names and hashes are.
    let why = "";
    try {
      const { version, run, ended, before, refs } = JSON.parse(bytes.toString("utf8"));
      if (typeof version === "number" && version !== KEPT_VERSION) why = `: version is ${version}, not ${KEPT_VERSION}`;
      if (version !== KEPT_VERSION || run !== id || typeof ended !== "boolean") throw new Error("another form");
      checkSettings(before, "before");
      if (refs !== "unreadable" && !(Array.isArray(refs) && refs.every(isLeftRef))) throw new Error("another form");
      return { version, run, ended, before, refs };
    } catch {
      throw new Error(`${pathOf(id)} is not one this pharn-loop writes${why}`);
    }
  };
  const drop = (id: string): void => rmSync(pathOf(id), { force: true, recursive: true });

  return {
    open: async (id, refs = []) => {
      const before = (opened.get(id) ?? found(id))?.before ?? (await read());
      const kept: Kept = { version: KEPT_VERSION, run: id, ended: false, before, refs: [...refs] };
      write(kept);
      opened.set(id, kept);
    },
    close: async (id, mayStillRun, refs = []) => {
      try {
        const kept = opened.get(id);
        if (kept === undefined) throw new Error("this run kept none");
        // Written first: it stays when the comparison fails.
        write({ ...kept, ended: !mayStillRun, refs: refs === "unreadable" ? refs : [...refs] });
        if (refs === "unreadable" || mayStillRun || (await changes(kept.before)).length > 0) return false;
        if (refs.length === 0) drop(id);
        return true;
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        say(
          `pharn-loop: cannot tell whether the git settings are as this run found them, and the next run asks: ${why}\n`,
        );
        return false;
      }
    },
    runs: () => {
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch (error) {
        // Where a file stands in the way no run starts: it cannot make the seals' directory, and says so. Any other failure
        // is not taken for none: a turn could have made the directory one that nobody lists.
        const { code } = error as NodeJS.ErrnoException;
        if (code === "ENOENT" || code === "ENOTDIR") return [];
        throw error;
      }
      return names
        .filter((name) => name.endsWith(END))
        .map((name) => name.slice(0, -END.length))
        .filter(isRunId)
        .sort();
    },
    found,
    refsThere: (refs) => stillThere(commonDir, worktreeEnv(env), refs),
    changes,
    all: async () =>
      Object.entries(await gitSettings(commonDir, worktreeEnv(env), { shared: true, record: true, list: true })).map(
        ([name, { shows }]) => `${name}: ${shows}`,
      ),
    drop,
  };
}
