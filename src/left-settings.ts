import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isRunId } from "./driver/run-id.js";
import { makeDirDurably, readRegularFile, replaceFile } from "./driver/run-store.js";
import { checkSettings, type GitSetting } from "./driver/state.js";
import { gitSettings, type SettingChange, settingChanges } from "./gate/git-settings.js";
import { worktreeEnv } from "./git.js";

// What a run found of the hooks and git settings that every worktree of the repository shares, kept for the next `run`
// (CORE-1608).
//
// Why: a run records them just before its first agent turn, so what an earlier run's turn left there would count as the
// person's. A run writes them here before that turn, and removes the file at its end when it changed nothing. Otherwise the
// next `run` names what is not as this run found it, and refuses until a person undoes it or takes it as theirs
// (`pharn-loop git-settings accept`). It is held against what was there before the turn, not against what the run left: a
// hook that a turn wrote can change itself once the person's own git starts it.
//
// Where: `<run id>.git-settings.json` beside the run's seal (run-seal.ts), outside the repository, where an agent's sandbox
// does not let a command write. It is no part of the run's state: `clean` leaves it.
//
// What it cannot stop: code that runs as the user in no sandbox can remove or rewrite the file, as it can the seal. A turn
// that does so gains nothing while its driver lives, since that one writes it again from memory once the step has ended.

/** The version of the file's form, and of what `gitSettings` gives: its names, and what each hash is of. */
export const KEPT_VERSION = 1;

/** What a file of this kind has after the run's id. A run's seal has no such name, and the run store lists none of these. */
const END = ".git-settings.json";

interface Kept {
  version: typeof KEPT_VERSION;
  run: string;
  /** The names of what the run changed, as it read them at its end. Null while it goes on, and when it could not say. */
  changed: string[] | null;
  /** What was there before the run's first agent turn. */
  before: Record<string, GitSetting>;
}

export interface LeftSettings {
  /** Keeps what is there now for run `id`, or what the run kept already, when it goes on. Rejects when it cannot. */
  open: (id: string) => Promise<void>;
  /**
   * Ends what `open` kept, once nothing of the run runs: `changed` says whether its last comparison found a change, or null
   * when it could not compare or something of it may still run, so that every difference counts later. Never rejects.
   */
  close: (id: string, changed: boolean | null) => Promise<void>;
  /** The runs that kept something, oldest first. Throws when nothing can say so. */
  runs: () => string[];
  /**
   * What is there now and is not as run `id` found it: of what the run changed when it `ended` with a comparison, of all of
   * it otherwise. Rejects when the file or the repository cannot be read.
   */
  left: (id: string) => Promise<{ ended: boolean; changes: SettingChange[] }>;
  /** Removes what run `id` kept. */
  drop: (id: string) => void;
}

/**
 * What runs of the repository whose git common directory is `commonDir` keep in `dir`, its seals' directory. The hooks and
 * settings are those a git reads there with `env`. `say` is told why the next run will not know what a run changed.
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
  const read = (before: Record<string, GitSetting> = {}): Promise<Record<string, GitSetting>> =>
    gitSettings(commonDir, worktreeEnv(env), { shared: true, before });
  /** What this process opened: a turn can remove or rewrite the file. */
  const opened = new Map<string, Kept>();
  const write = (kept: Kept): void => {
    makeDirDurably(dir);
    replaceFile(pathOf(kept.run), `${JSON.stringify(kept)}\n`, true);
  };
  const keptBy = (id: string): Kept | null => {
    let bytes: Buffer;
    try {
      bytes = readRegularFile(pathOf(id));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    try {
      const { version, run, changed, before } = JSON.parse(bytes.toString("utf8"));
      const names = changed === null || (Array.isArray(changed) && changed.every((name) => typeof name === "string"));
      if (version !== KEPT_VERSION || run !== id || !names) throw new Error("another form");
      checkSettings(before, "before");
      return { version, run, changed, before };
    } catch {
      throw new Error(`${pathOf(id)} is not one this pharn-loop writes`);
    }
  };
  const drop = (id: string): void => rmSync(pathOf(id), { force: true });

  return {
    open: async (id) => {
      const before = keptBy(id)?.before ?? (await read());
      const kept: Kept = { version: KEPT_VERSION, run: id, changed: null, before };
      write(kept);
      opened.set(id, kept);
    },
    close: async (id, changed) => {
      try {
        if (changed === false) return drop(id);
        const kept = opened.get(id);
        if (kept === undefined) throw new Error("this run kept none");
        // First as it was opened, so that every difference counts when the comparison fails.
        write(kept);
        if (changed === null) return;
        const names = settingChanges(kept.before, await read(kept.before)).map(({ name }) => name);
        // All that the run changed can be in its own worktree, which no other run reads.
        if (names.length === 0) drop(id);
        else write({ ...kept, changed: names });
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        say(`pharn-loop: cannot say for the next run what this one changed of the git settings: ${why}\n`);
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
    left: async (id) => {
      const kept = keptBy(id);
      if (kept === null) return { ended: true, changes: [] };
      const { changed, before } = kept;
      const changes = settingChanges(before, await read(before));
      return { ended: changed !== null, changes: changes.filter(({ name }) => changed?.includes(name) ?? true) };
    },
    drop,
  };
}
